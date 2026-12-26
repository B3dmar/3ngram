-- issue #572: the daily idle-client cleanup (deleteClients) removed a collected
-- client's codes through ON DELETE CASCADE, which takes the rows in scan
-- order. A disconnect, a password reset, an erasure, revokeActorGrantsOnAccount
-- and a revoking password change lock an account's codes in id order, so two
-- shared code rows could deadlock the cleanup against one of them. The purge
-- (0055) left only codes that expired within the last day for the cascade, so
-- this was rare, not impossible.
--
-- deleteClients now calls this first, in the DELETE's transaction. It picks
-- the named clients that match the cleanup's predicate (never used, no live
-- grant) and locks their rows, then locks their codes in id order in one
-- acquisition across all of them, and returns the picked ids. The DELETE
-- removes only those ids, still under its own guards, so the cascade finds
-- every code it takes already locked:
--  - a code or token insert takes KEY SHARE on its client row, so once the
--    picked rows are locked no code can join those clients before the DELETE;
--  - the code scan runs after that, on a new snapshot, so it sees every code
--    committed before the rows were locked;
--  - a client with an insert in flight holds its row, and SKIP LOCKED leaves
--    it to the next pass, as it does a client that becomes collectable after
--    the pick.
-- No path that locks codes in id order (a disconnect, a reset, an erasure, a
-- code's consume) locks a client row, and the inserts take no code lock
-- before their client row, so the two orders cannot meet in a cycle.
-- It changes nothing and returns client ids (oauth_clients is a global table,
-- not tenant data), never a code.
-- The cleanup runs as the runtime role with no tenant bound, so RLS would show
-- it no code: a definer, with a pinned search_path, like
-- auth_purge_expired_oauth_codes (0055). EXECUTE is revoked from PUBLIC; the
-- app_user grant lives in provision-roles.sql.
CREATE OR REPLACE FUNCTION auth_lock_collectable_client_codes(p_client_ids text[])
RETURNS text[]
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_clients text[];
BEGIN
  v_clients := ARRAY(
    SELECT k.client_id FROM oauth_clients k
    WHERE k.client_id = ANY (p_client_ids)
      AND k.last_used_at IS NULL
      AND NOT auth_client_has_grants(k.client_id)
    ORDER BY k.client_id
    FOR UPDATE SKIP LOCKED
  );
  PERFORM 1 FROM oauth_codes c
  WHERE c.client_id = ANY (v_clients)
  ORDER BY c.id
  FOR UPDATE;
  RETURN v_clients;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION auth_lock_collectable_client_codes(text[]) FROM PUBLIC;
