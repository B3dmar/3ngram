-- issue #572: the daily idle-client cleanup (deleteClients) removed a collected
-- client's codes through ON DELETE CASCADE, which takes the rows in scan
-- order. A disconnect, a password reset, an erasure, revokeActorGrantsOnAccount
-- and a revoking password change lock an account's codes in id order, so two
-- shared code rows could deadlock the cleanup against one of them. The purge
-- (0055) left only codes that expired within the last day for the cascade, so
-- this was rare, not impossible.
--
-- deleteClients now calls this first, in the DELETE's transaction: it locks,
-- in id order and in one acquisition across every named client, the codes of
-- those clients that still match the cleanup's predicate (never used, no
-- live grant), the predicate the DELETE checks again. The cascade then finds
-- those rows already locked.
-- Narrow by construction:
--  - it locks only the codes of clients the DELETE could remove. A used
--    client or one with a live grant keeps its codes unlocked, so a sign-in
--    in flight never waits on the cleanup;
--  - it changes nothing and returns a count, never a row.
-- The cleanup runs as the runtime role with no tenant bound, so RLS would show
-- it no code: a definer, with a pinned search_path, like
-- auth_purge_expired_oauth_codes (0055). EXECUTE is revoked from PUBLIC; the
-- app_user grant lives in provision-roles.sql.
CREATE OR REPLACE FUNCTION auth_lock_collectable_client_codes(p_client_ids text[])
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_count integer;
BEGIN
  PERFORM 1 FROM oauth_codes c
  WHERE c.client_id = ANY (p_client_ids)
    AND EXISTS (
      SELECT 1 FROM oauth_clients k
      WHERE k.client_id = c.client_id AND k.last_used_at IS NULL
    )
    AND NOT auth_client_has_grants(c.client_id)
  ORDER BY c.id
  FOR UPDATE OF c;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION auth_lock_collectable_client_codes(text[]) FROM PUBLIC;
