-- issue #591: auth_revoke_login_grants (0054) let a NULL login through its
-- guard when the calling transaction was bound to no tenant: the unset
-- app.user_id and the NULL argument are both NULL, and IS DISTINCT FROM calls
-- two NULLs the same. Every predicate below then matched nothing, so it was
-- harmless, but the function must refuse a NULL login outright rather than
-- rely on that. The rest is 0054's body unchanged: the guard for a bound
-- caller, the reset's lock order (0051: tokens in id order over both sets in
-- one acquisition, then codes in id order), and a count of tokens, never a row.
-- CREATE OR REPLACE keeps the function's owner and its grants: EXECUTE stays
-- revoked from PUBLIC and granted to app_user by provision-roles.sql.
CREATE OR REPLACE FUNCTION auth_revoke_login_grants(p_login uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_count integer;
BEGIN
  IF p_login IS NULL THEN
    RAISE EXCEPTION 'auth_revoke_login_grants: login is required'
      USING ERRCODE = 'null_value_not_allowed';
  END IF;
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
