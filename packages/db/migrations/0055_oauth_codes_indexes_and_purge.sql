-- issue #572: oauth_codes had only its expiry index, and nothing removed a
-- used or expired code. Rows left only through account erasure, a client's
-- cascade, a password reset and, since #589 and #590, a disconnect and an
-- opt-in password change. Each of those finds an account's codes by user_id,
-- the reset and the password change also by actor, and scanned the whole
-- table to do it, some while holding the account-lifecycle lock.
--
-- Two indexes for those lookups. Built in the migration's transaction, so not
-- CONCURRENTLY: each takes a SHARE lock on oauth_codes for the build, which
-- blocks a consent or an exchange for that long. The table holds one short
-- row per authorization and no large column.
CREATE INDEX "oauth_codes_user_id_idx" ON "oauth_codes" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "oauth_codes_actor_user_id_idx" ON "oauth_codes" USING btree ("actor_user_id") WHERE actor_user_id IS NOT NULL;--> statement-breakpoint
-- A purge for the daily cleanup pass (the worker's gc-clients job), which runs
-- as the runtime role with no tenant bound: RLS would show it no code at all,
-- so this is a definer, like auth_client_has_grants (0014).
-- Narrow by construction:
--  - it deletes only codes that expired more than one day ago. The margin is
--    fixed here, not a parameter: a code is exchangeable for about a minute,
--    and the pair insert reads its code row again moments after the consume,
--    so nothing in flight can still depend on a code this old. The caller
--    chooses only how many rows one call may take;
--  - it returns a count, never a row.
-- It cannot deadlock with the paths that lock codes in id order (reset,
-- erasure, disconnect, revokeActorGrantsOnAccount, the password change): rows
-- another transaction holds are skipped (SKIP LOCKED) and taken by a later
-- pass. It also narrows what the idle-client cascade deletes in scan order to
-- codes that expired within the last day (and any backlog past a pass's cap),
-- so that cascade's rare deadlock with a disconnect gets rarer, not impossible.
-- SECURITY DEFINER with a pinned search_path like the auth resolvers (0003,
-- 0020). EXECUTE is revoked from PUBLIC; the app_user grant lives in
-- provision-roles.sql, like every other resolver's.
CREATE OR REPLACE FUNCTION auth_purge_expired_oauth_codes(p_limit integer)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_count integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10000 THEN
    RAISE EXCEPTION 'auth_purge_expired_oauth_codes: limit must be between 1 and 10000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- ARRAY(...) and not IN (...): the planner may run an IN subquery more than
  -- once, and with SKIP LOCKED each run can return other rows, so the limit
  -- would not hold. The array is computed once.
  DELETE FROM oauth_codes c
  WHERE c.id = ANY (ARRAY(
    SELECT o.id FROM oauth_codes o
    WHERE o.expires_at < now() - interval '1 day'
    ORDER BY o.expires_at
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  ));
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION auth_purge_expired_oauth_codes(integer) FROM PUBLIC;
