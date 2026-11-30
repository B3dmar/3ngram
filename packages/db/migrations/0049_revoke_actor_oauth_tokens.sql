-- issue #506: erasing a login revokes the live OAuth tokens it authorized for
-- OTHER accounts (oauth_tokens.actor_user_id, 0048). eraseAccountData runs in
-- withTenant(actor), and RLS confines it to the actor's own rows, so this is
-- the erasure's one cross-tenant write. Narrow by construction:
--  - acts only once the actor is a deletion tombstone in the calling
--    transaction (account-delete.ts isAccountTombstoned: marker email or
--    erased hash), and refuses a caller bound to any other tenant. An unbound
--    caller is the owner-connection erasure that #494 tests;
--  - a soft revoke of still-live rows naming this actor on another account;
--    returns a count, never a row.
-- SECURITY DEFINER with a pinned search_path like the auth resolvers (0003,
-- 0020); oauth_tokens is ENABLE-not-FORCE RLS (0028), so the owner bypasses
-- it here. EXECUTE is revoked from PUBLIC; the app_user grant lives in
-- provision-roles.sql, like every other resolver's.
CREATE OR REPLACE FUNCTION auth_revoke_actor_oauth_tokens(p_actor uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_count integer;
BEGIN
  IF coalesce(nullif(current_setting('app.user_id', true), ''), p_actor::text)
       IS DISTINCT FROM p_actor::text
     OR NOT EXISTS (
       SELECT 1 FROM users u
       WHERE u.id = p_actor
         AND (u.email = 'deleted-' || p_actor::text || '@deleted.invalid'
              OR u.password_hash = '!erased')
     ) THEN
    RAISE EXCEPTION 'auth_revoke_actor_oauth_tokens: caller is not the erased actor'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE oauth_tokens t SET revoked_at = now()
  WHERE t.actor_user_id = p_actor AND t.user_id <> p_actor AND t.revoked_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION auth_revoke_actor_oauth_tokens(uuid) FROM PUBLIC;
