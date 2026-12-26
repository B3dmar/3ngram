-- SPDX-License-Identifier: Apache-2.0
-- issue #653: the logins that may authorize an account, for that account's own
-- data export. It reveals which OTHER users hold access, so unlike
-- auth_list_account_grants it answers ONLY a caller bound to p_account: a
-- caller bound to another account and an unbound caller are both refused.
-- Returns the login's id and the grant's label, never its email or other
-- personal data. Every grant on the account whose login is not a deletion
-- tombstone is listed, a login with an unverified email included, since its
-- grant row exists. EXECUTE is granted to app_user in provision-roles.sql.
-- TRUSTED: account_grants is closed to the runtime role; reads only the bound account's rows
CREATE FUNCTION auth_list_account_logins(p_account uuid)
RETURNS TABLE (login_user_id uuid, label text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF p_account IS NULL THEN
    RAISE EXCEPTION 'auth_list_account_logins: account is required'
      USING ERRCODE = 'null_value_not_allowed';
  END IF;
  IF nullif(current_setting('app.user_id', true), '') IS DISTINCT FROM p_account::text THEN
    RAISE EXCEPTION 'auth_list_account_logins: caller is not bound to this account'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY
    SELECT g.login_user_id, g.label
    FROM account_grants g
    JOIN users u ON u.id = g.login_user_id
    WHERE g.account_user_id = p_account
      AND u.email <> 'deleted-' || u.id::text || '@deleted.invalid'
      AND u.password_hash <> '!erased'
    ORDER BY g.created_at, g.login_user_id;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION auth_list_account_logins(uuid) FROM PUBLIC;
