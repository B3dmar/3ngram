-- issue #571: a password change can, when the user asks for it, also end every
-- OAuth grant the login made: its own tokens and codes, and those it authorized
-- for OTHER accounts (oauth_tokens.actor_user_id / oauth_codes.actor_user_id,
-- 0048). A password reset always does this (auth_reset_password, 0051); a
-- change does it only on request, so a routine change keeps connectors
-- connected.
--
-- rotatePasswordAndRevokeOthers runs in withTenant(login), and RLS confines it
-- to the login's own rows, so the rows naming it as actor on another account
-- need a definer. Narrow by construction:
--  - it acts only for the tenant the calling transaction is bound to: a
--    caller bound to another account, or to none, is refused. A login can end
--    what it authorized itself, nothing else;
--  - a soft revoke of still-live token rows and a delete of code rows, each
--    scoped to rows this login holds or authorized; returns a count of tokens,
--    never a row.
-- Lock order is the reset's (0051): tokens in id order over both sets in one
-- acquisition, then codes in id order, so a reciprocal reset, erasure,
-- disconnect or another login's change takes overlapping rows in one order.
-- The caller has already written the login's users row, which is what a code
-- exchange and a code mint in flight hold FOR SHARE: they have committed, and
-- their rows are revoked here, or they run after and are refused.
-- SECURITY DEFINER with a pinned search_path like the auth resolvers (0003,
-- 0020). EXECUTE is revoked from PUBLIC; the app_user grant lives in
-- provision-roles.sql, like every other resolver's.
CREATE OR REPLACE FUNCTION auth_revoke_login_grants(p_login uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_count integer;
BEGIN
  IF nullif(current_setting('app.user_id', true), '') IS DISTINCT FROM p_login::text THEN
    RAISE EXCEPTION 'auth_revoke_login_grants: caller is not the login'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM 1 FROM oauth_tokens t
  WHERE (t.user_id = p_login OR t.actor_user_id = p_login) AND t.revoked_at IS NULL
  ORDER BY t.id
  FOR UPDATE;
  UPDATE oauth_tokens t SET revoked_at = now()
  WHERE (t.user_id = p_login OR t.actor_user_id = p_login) AND t.revoked_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  PERFORM 1 FROM oauth_codes c
  WHERE c.user_id = p_login OR c.actor_user_id = p_login
  ORDER BY c.id
  FOR UPDATE;
  DELETE FROM oauth_codes c
  WHERE c.user_id = p_login OR c.actor_user_id = p_login;
  RETURN v_count;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION auth_revoke_login_grants(uuid) FROM PUBLIC;
