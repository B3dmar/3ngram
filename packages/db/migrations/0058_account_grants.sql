-- issue #639: which other accounts a login may authorize a connector for.
-- #506 gave the server Extension a resolveActAs hook that must answer that
-- question from committed state, before any tenant is bound, and no table held
-- the answer. The engine stores these rows for a deployment and never reads
-- them to make a decision; self-host has no hook and writes no row.
--
-- A system table like users: no user_id, no tenant policy, and therefore no
-- row-level security (every RLS table in this schema carries tenant_isolation).
-- It is closed by grants instead: provision-roles.sql gives the runtime role NO
-- privilege on it, so withTenant code can neither read nor write it. The four
-- SECURITY DEFINER functions below are the only way in. Each pins its
-- search_path like the auth resolvers (0003), EXECUTE is revoked from PUBLIC
-- here and granted to app_user in provision-roles.sql.
CREATE TABLE "account_grants" (
	"login_user_id" uuid NOT NULL,
	"account_user_id" uuid NOT NULL,
	"label" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_grants_pk" PRIMARY KEY("login_user_id","account_user_id"),
	CONSTRAINT "account_grants_distinct_users_check" CHECK ("account_grants"."login_user_id" <> "account_grants"."account_user_id"),
	CONSTRAINT "account_grants_label_length_check" CHECK (char_length("account_grants"."label") BETWEEN 1 AND 120)
);
--> statement-breakpoint
ALTER TABLE "account_grants" ADD CONSTRAINT "account_grants_login_user_id_users_id_fk" FOREIGN KEY ("login_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_grants" ADD CONSTRAINT "account_grants_account_user_id_users_id_fk" FOREIGN KEY ("account_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_grants_account_user_id_idx" ON "account_grants" USING btree ("account_user_id");--> statement-breakpoint
-- The accounts p_login may authorize, for the picker and for the check after
-- it: only accounts that are live (not a deletion tombstone, the test
-- account-delete.ts isAccountTombstoned makes) and whose email is verified,
-- which is the resolver's duty in the ActAsResolver contract. A caller bound
-- to a tenant other than the login is refused; the consent step is unbound.
CREATE FUNCTION auth_list_account_grants(p_login uuid)
RETURNS TABLE (account_user_id uuid, label text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF p_login IS NULL THEN
    RAISE EXCEPTION 'auth_list_account_grants: login is required'
      USING ERRCODE = 'null_value_not_allowed';
  END IF;
  IF coalesce(nullif(current_setting('app.user_id', true), ''), p_login::text)
       IS DISTINCT FROM p_login::text THEN
    RAISE EXCEPTION 'auth_list_account_grants: caller is bound to another account'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY
    SELECT g.account_user_id, g.label
    FROM account_grants g
    JOIN users u ON u.id = g.account_user_id
    WHERE g.login_user_id = p_login
      AND u.email_verified_at IS NOT NULL
      AND u.email <> 'deleted-' || u.id::text || '@deleted.invalid'
      AND u.password_hash <> '!erased'
    ORDER BY g.created_at, g.account_user_id;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION auth_list_account_grants(uuid) FROM PUBLIC;--> statement-breakpoint
-- Record that p_login may authorize p_account, or replace the label of a grant
-- that exists. Returns true when the row is new. A caller bound to a tenant is
-- refused: that transaction is serving the tenant's request, and no tenant
-- request may hand out accounts. This is a guard against a misplaced call, NOT
-- a privilege boundary: any runtime-role connection with no tenant bound passes
-- it, so a deployment keeps its calls off every request path. A blank label is
-- refused. Both users must exist and be live; their rows are locked FOR KEY
-- SHARE in id order first, so an erasure of either (it rewrites users.email, a
-- key column) waits for this insert and then removes the row through
-- auth_drop_account_grants, or has already committed and is seen here as a
-- tombstone.
--
-- LOCK ORDER, for all four functions and the erasure: users rows in id order,
-- then account_grants rows in key order. Call each in its own short
-- transaction; a caller that takes the account-lifecycle advisory lock after
-- one of these reverses the erasure's order.
CREATE FUNCTION auth_grant_account(p_login uuid, p_account uuid, p_label text)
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
  INSERT INTO account_grants AS g (login_user_id, account_user_id, label)
  VALUES (p_login, p_account, p_label)
  ON CONFLICT ON CONSTRAINT account_grants_pk DO UPDATE SET label = EXCLUDED.label
  RETURNING (old.login_user_id IS NULL) INTO v_inserted;
  RETURN v_inserted;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION auth_grant_account(uuid, uuid, text) FROM PUBLIC;--> statement-breakpoint
-- Withdraw p_account from p_login. Returns whether a row existed. Unbound
-- callers only, as for the grant, and the same guard-not-boundary note
-- applies. It takes the grant's users locks first, so a transaction that
-- withdraws and then grants cannot deadlock with an erasure. This deletes the
-- row and nothing else: the caller ends the grants already issued with
-- revokeActorGrant, after this has committed, as the ActAsResolver contract
-- says.
CREATE FUNCTION auth_withdraw_account(p_login uuid, p_account uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_count integer;
BEGIN
  IF p_login IS NULL OR p_account IS NULL THEN
    RAISE EXCEPTION 'auth_withdraw_account: login and account are required'
      USING ERRCODE = 'null_value_not_allowed';
  END IF;
  IF nullif(current_setting('app.user_id', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'auth_withdraw_account: caller is bound to an account'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM 1 FROM users u WHERE u.id IN (p_login, p_account) ORDER BY u.id FOR KEY SHARE;
  DELETE FROM account_grants g
  WHERE g.login_user_id = p_login AND g.account_user_id = p_account;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count > 0;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION auth_withdraw_account(uuid, uuid) FROM PUBLIC;--> statement-breakpoint
-- Erasure keeps the users row as a tombstone, so the foreign keys' ON DELETE
-- CASCADE never fires for it. This removes every grant an erased user holds or
-- is the subject of. Narrow like auth_revoke_actor_oauth_tokens (0049): it acts
-- only once p_user is a tombstone in the calling transaction, and refuses a
-- caller bound to any other tenant. Returns a count, never a row. The rows
-- are locked in key order before the delete, so two erasures of logins that
-- granted each other take them in the same order.
CREATE FUNCTION auth_drop_account_grants(p_user uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_count integer;
BEGIN
  IF p_user IS NULL THEN
    RAISE EXCEPTION 'auth_drop_account_grants: user is required'
      USING ERRCODE = 'null_value_not_allowed';
  END IF;
  IF coalesce(nullif(current_setting('app.user_id', true), ''), p_user::text)
       IS DISTINCT FROM p_user::text
     OR NOT EXISTS (
       SELECT 1 FROM users u
       WHERE u.id = p_user
         AND (u.email = 'deleted-' || p_user::text || '@deleted.invalid'
              OR u.password_hash = '!erased')
     ) THEN
    RAISE EXCEPTION 'auth_drop_account_grants: caller is not the erased user'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM 1 FROM account_grants g
  WHERE g.login_user_id = p_user OR g.account_user_id = p_user
  ORDER BY g.login_user_id, g.account_user_id FOR UPDATE;
  DELETE FROM account_grants g
  WHERE g.login_user_id = p_user OR g.account_user_id = p_user;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION auth_drop_account_grants(uuid) FROM PUBLIC;
