-- issue #653: the verified-email refusal moves into auth_grant_account, so it
-- holds for a direct SQL call, and the operator role that now owns this call
-- (provision-roles.sql) needs no read on users. Otherwise the 0058 body.
-- CREATE OR REPLACE keeps the owner and the existing grants.
-- TRUSTED: replaces the 0058 resolver; search_path pinned, PUBLIC stays revoked
CREATE OR REPLACE FUNCTION auth_grant_account(p_login uuid, p_account uuid, p_label text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_live integer;
  v_inserted boolean;
BEGIN
  IF p_login IS NULL OR p_account IS NULL OR p_label IS NULL THEN
    RAISE EXCEPTION 'auth_grant_account: login, account and label are required'
      USING ERRCODE = 'null_value_not_allowed';
  END IF;
  IF nullif(current_setting('app.user_id', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'auth_grant_account: caller is bound to an account'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_login = p_account THEN
    RAISE EXCEPTION 'auth_grant_account: a login needs no grant for itself'
      USING ERRCODE = 'check_violation';
  END IF;
  IF btrim(p_label, E' \t\n\r') = '' THEN
    RAISE EXCEPTION 'auth_grant_account: label is blank'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM 1 FROM users u WHERE u.id IN (p_login, p_account) ORDER BY u.id FOR KEY SHARE;
  SELECT count(*) INTO v_live FROM users u
  WHERE u.id IN (p_login, p_account)
    AND u.email <> 'deleted-' || u.id::text || '@deleted.invalid'
    AND u.password_hash <> '!erased';
  IF v_live <> 2 THEN
    RAISE EXCEPTION 'auth_grant_account: login or account is unknown or erased'
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  -- After the refusal above, so an erased user is never reported as
  -- unverified. FOR KEY SHARE is enough: only erasure clears this column, and it
  -- rewrites users.email, a key column, so it waits for this transaction.
  PERFORM 1 FROM users u WHERE u.id = p_account AND u.email_verified_at IS NOT NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'auth_grant_account: account has no verified email'
      USING ERRCODE = 'NG001';  -- ours alone: unverified account
  END IF;
  INSERT INTO account_grants AS g (login_user_id, account_user_id, label)
  VALUES (p_login, p_account, p_label)
  ON CONFLICT ON CONSTRAINT account_grants_pk DO UPDATE SET label = EXCLUDED.label
  RETURNING (old.login_user_id IS NULL) INTO v_inserted;
  RETURN v_inserted;
END;
$$;
