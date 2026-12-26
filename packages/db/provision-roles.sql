-- SPDX-License-Identifier: Apache-2.0
-- The ONLY place roles and GRANTs live (avoids repeating per-migration
-- role guards across many migrations; we centralize instead).
-- Idempotent. Run with the OWNER/unpooled connection during initial
-- provisioning and after migrations that create or replace app-used objects.
-- Password is set out-of-band: ALTER ROLE app_user PASSWORD '...' at provision time.

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    CREATE ROLE app_user LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END $$;

-- Re-assert NOBYPASSRLS on every provisioning run (defense in depth): the DO
-- block above only sets it when the role is first created. Tolerant of managed
-- Postgres (e.g. Neon) where the provisioning role (neondb_owner) lacks the
-- privilege to alter the BYPASSRLS attribute — only a superuser/cloud_admin
-- can, and the CREATE above already sets NOBYPASSRLS, so a no-op failure here
-- is safe to swallow.
DO $$ BEGIN
  ALTER ROLE app_user NOBYPASSRLS;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'skipping ALTER ROLE app_user NOBYPASSRLS: insufficient privilege (managed Postgres); role already NOBYPASSRLS from CREATE';
END $$;

-- Baseline: nothing.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM app_user;
GRANT USAGE ON SCHEMA public TO app_user;

-- Identity. users + oauth_clients are system tables (no user_id); the rest
-- are RLS-enforced. Pre-tenant credential lookups go ONLY through the
-- SECURITY DEFINER resolvers (migrations/0003_auth_resolvers.sql).
GRANT SELECT, INSERT, UPDATE ON users, user_sessions, api_keys, oauth_clients, oauth_tokens TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON oauth_codes, user_sessions, password_reset_tokens, email_verification_tokens TO app_user; -- short-lived rows get cleaned up
GRANT SELECT, INSERT, UPDATE ON user_profile_attributes TO app_user; -- onboarding profiling, RLS-enforced; upsert, no DELETE
GRANT SELECT, INSERT, UPDATE ON user_retrieval_policy TO app_user; -- retrieval-scope policy (issue #47), RLS-enforced; upsert, no DELETE
GRANT SELECT, INSERT, UPDATE ON user_write_scope_policy TO app_user; -- write-scope policy (issue #235), RLS-enforced; upsert, no DELETE
GRANT SELECT, INSERT, UPDATE ON user_judgment_policy TO app_user; -- judgment opt-in (issue #225), RLS-enforced; upsert, no DELETE
GRANT SELECT, INSERT, UPDATE ON resolution_proposals TO app_user; -- closer mid-band proposals (issue #229), RLS-enforced; decide = UPDATE, no DELETE
GRANT SELECT, INSERT, UPDATE ON retention_proposals TO app_user; -- forgetting-pass verdicts (docs/concepts/forgetting-pass.mdx), RLS-enforced; decide = UPDATE, no DELETE
GRANT EXECUTE ON FUNCTION auth_resolve_session(text) TO app_user;
GRANT EXECUTE ON FUNCTION auth_resolve_api_key(text) TO app_user;
GRANT EXECUTE ON FUNCTION auth_resolve_oauth_token(text) TO app_user;
GRANT EXECUTE ON FUNCTION auth_consume_oauth_code(text) TO app_user;
-- SECURITY DEFINER existence check the registered-but-never-used client GC uses
-- to skip token/code-bearing clients (migrations/0015). The GC runs tenant-less,
-- so it cannot read the RLS-protected oauth_tokens/oauth_codes directly.
GRANT EXECUTE ON FUNCTION auth_client_has_grants(text) TO app_user;
-- Forgotten-password reset: the SECURITY DEFINER single-use consume resolver
-- (migrations/0015). The reset POST runs tenant-less (no current session), so it
-- cannot touch the RLS-protected password_reset_tokens table directly.
GRANT EXECUTE ON FUNCTION auth_consume_password_reset_token(text) TO app_user;
-- Atomic per-user-serialized reset (migrations/0016 takeover fix):
-- consumes the token, rotates the password, revokes all sessions, and burns
-- sibling tokens in ONE tx behind a per-user advisory lock. Tenant-less like the
-- consume resolver, so EXECUTE on the SECURITY DEFINER function is its only need.
GRANT EXECUTE ON FUNCTION auth_reset_password(text, text) TO app_user;
-- Cheap read-only token-validity check (migrations/0016) the reset route runs
-- BEFORE argon2 hashing so bogus tokens cannot burn CPU/memory (DoS hardening).
GRANT EXECUTE ON FUNCTION auth_peek_reset_token(text) TO app_user;
-- Email verification for self-serve signup mirrors password-reset: token lookup
-- and verification are tenant-less, so the SECURITY DEFINER functions are the
-- only pre-tenant access path into email_verification_tokens.
GRANT EXECUTE ON FUNCTION auth_peek_email_verification_token(text, text) TO app_user;
GRANT EXECUTE ON FUNCTION auth_verify_email(text, text) TO app_user;
-- Self-serve signup token issuance must be atomic with user creation / password
-- replacement so stale links cannot verify a later password state.
GRANT EXECUTE ON FUNCTION auth_create_unverified_signup(text, text, text, text, timestamp with time zone) TO app_user;
GRANT EXECUTE ON FUNCTION auth_retry_unverified_signup(uuid, text, text, text, text, timestamp with time zone) TO app_user;
-- Resend serializes with the above via the auth_verify_email advisory
-- lock and re-checks live + verified state under it (0021).
GRANT EXECUTE ON FUNCTION auth_resend_email_verification(uuid, text, text, timestamp with time zone) TO app_user;
-- Account erasure revokes the OAuth tokens the erased login authorized for other
-- accounts (issue #506, 0049); RLS would confine it to its own tenant.
GRANT EXECUTE ON FUNCTION auth_revoke_actor_oauth_tokens(uuid) TO app_user;
-- A password change that also ends the login's OAuth grants revokes those it
-- authorized for other accounts (issue #571, 0054); it refuses any caller not
-- bound to that login.
GRANT EXECUTE ON FUNCTION auth_revoke_login_grants(uuid) TO app_user;
-- The daily cleanup purges authorization codes that expired more than a day
-- ago (issue #572, 0055); it runs with no tenant bound, so RLS would hide them.
GRANT EXECUTE ON FUNCTION auth_purge_expired_oauth_codes(integer) TO app_user;
-- Before it removes idle clients, it locks their codes in id order (issue #572,
-- 0057), with no tenant bound for the same reason.
GRANT EXECUTE ON FUNCTION auth_lock_collectable_client_codes(text[]) TO app_user;
-- account_grants (issue #639, 0058): which other accounts a login may authorize
-- a connector for. The runtime role gets NO privilege on the table itself (the
-- baseline REVOKE above stands); five functions are the only way in. A
-- deployment's consent hook lists, erasure drops an erased user's rows, and the
-- data export lists an account's logins (0062), for a caller bound to that
-- account only. Granting and withdrawing belong to the operator role below.
GRANT EXECUTE ON FUNCTION auth_list_account_grants(uuid) TO app_user;
GRANT EXECUTE ON FUNCTION auth_list_account_logins(uuid) TO app_user;
GRANT EXECUTE ON FUNCTION auth_drop_account_grants(uuid) TO app_user;

-- Memory domain (RLS-enforced; append-and-supersede => NO DELETE on memory data)
GRANT SELECT, INSERT, UPDATE ON memories, memory_edges, commitments, facts, consolidation_proposals, fact_proposals, scopes, agent_sessions TO app_user;

-- Scopes are a NAME/ALIAS REGISTRY, not memory data: deleting a scope row only
-- edits the registry (memories.scope is denormalized text with no FK, so a
-- deleted scope leaves memory rows untouched and valid). DELETE
-- is therefore granted on `scopes` ALONE; every memory-data table above stays
-- DELETE-denied (the append-only grant, asserted by the append-only suite).
GRANT DELETE ON scopes TO app_user;

-- oauth_clients DELETE is granted ALONE (not folded into line 21's SELECT/INSERT/
-- UPDATE) for the registered-but-never-used client GC: the
-- 30-day sweep deletes client rows that never minted a token.
GRANT DELETE ON oauth_clients TO app_user;

-- Append-only: INSERT and SELECT only. No UPDATE, no DELETE — immutability is a grant, not a convention.
GRANT SELECT, INSERT ON memory_events, audit_log TO app_user;

-- Ops
GRANT SELECT, INSERT ON llm_usage, eval_runs TO app_user;

-- Budget. user_budgets is an RLS-enforced tenant table: SELECT/INSERT/UPDATE, NO
-- DELETE (accounts retain their data — docs/concepts/data-model.mdx). plan_tiers is admin-managed
-- GLOBAL config: app_user reads the tier→cap for the budget resolver; writes are
-- admin-only (seeded by migration, edited via the owner/provisioning connection)
-- so a cap change is data, not code.
GRANT SELECT, INSERT, UPDATE ON user_budgets TO app_user;
GRANT SELECT ON plan_tiers TO app_user;
-- budget_reservations are transient in-flight spend holds (concurrency fix): the
-- gate INSERTs a reservation before a metered call and DELETEs it after, so this
-- table is MUTABLE — unlike the append-only llm_usage cost ledger.
GRANT SELECT, INSERT, DELETE ON budget_reservations TO app_user;
-- rate_limits: system table (no user_id/RLS) for rate-limiter-flexible counters; app_user upserts, reads, and DELETEs expired rows (#315).
GRANT SELECT, INSERT, UPDATE, DELETE ON rate_limits TO app_user;

-- Operator role (issue #653): the only role besides the owner that may hand out
-- or withdraw accounts. A group role with no login and no password; a deployment
-- grants it to the login of its operator process, never to the runtime role.
-- A provisioning role without CREATEROLE skips it: create the role as an admin
-- and run this file again. Keep this section last: psql runs statement by
-- statement, so the check below must not stop the file before other grants.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_operator') THEN
    CREATE ROLE app_operator NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'skipping CREATE ROLE app_operator: insufficient privilege; only the owner can grant accounts until it exists';
END $$;

-- An existing app_operator is trusted only as a plain group role. With LOGIN or
-- a powerful attribute it gets no account function, and the rest still applies.
DO $$
DECLARE
  v_unsafe boolean;
  v_members text;
BEGIN
  SELECT rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls
    INTO v_unsafe FROM pg_roles WHERE rolname = 'app_operator';
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF v_unsafe THEN
    REVOKE EXECUTE ON FUNCTION auth_grant_account(uuid, uuid, text) FROM app_operator;
    REVOKE EXECUTE ON FUNCTION auth_withdraw_account(uuid, uuid) FROM app_operator;
    RAISE WARNING 'app_operator can log in or has a powerful role attribute, so it was not given the account functions: remove the attribute or drop the role, then provision again';
    RETURN;
  END IF;
  GRANT USAGE ON SCHEMA public TO app_operator;
  GRANT EXECUTE ON FUNCTION auth_grant_account(uuid, uuid, text) TO app_operator;
  GRANT EXECUTE ON FUNCTION auth_withdraw_account(uuid, uuid) TO app_operator;
  SELECT string_agg(DISTINCT m.member::regrole::text, ', ') INTO v_members
    FROM pg_auth_members m
    WHERE m.roleid = 'app_operator'::regrole AND (m.inherit_option OR m.set_option);
  IF v_members IS NOT NULL THEN
    RAISE NOTICE 'members of app_operator can grant and withdraw accounts: %', v_members;
  END IF;
END $$;

-- Takes back the grant earlier versions of this file made. A REVOKE by a role
-- that may not revoke only warns, and any membership in app_operator (without
-- INHERIT, or ADMIN only) lets the runtime role get it back, so check both and
-- fail loudly. An owner or superuser is exempt. A failure under runMigrations(),
-- which sends this file as one query, rolls back all of it, the REVOKE included,
-- after the migrations have committed; under psql the earlier statements stay.
REVOKE EXECUTE ON FUNCTION auth_grant_account(uuid, uuid, text) FROM app_user;
REVOKE EXECUTE ON FUNCTION auth_withdraw_account(uuid, uuid) FROM app_user;
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_proc p
    WHERE p.oid IN ('auth_grant_account(uuid, uuid, text)'::regprocedure,
                    'auth_withdraw_account(uuid, uuid)'::regprocedure)
      AND NOT pg_has_role('app_user', p.proowner, 'MEMBER')
      AND (has_function_privilege('app_user', p.oid, 'EXECUTE')
        OR EXISTS (SELECT 1 FROM pg_roles r
                   WHERE r.rolname = 'app_operator' AND pg_has_role('app_user', r.oid, 'MEMBER')))
  ) THEN
    RAISE EXCEPTION 'app_user can still grant or withdraw accounts: remove its membership in app_operator, or provision as the function owner';
  END IF;
END $$;
