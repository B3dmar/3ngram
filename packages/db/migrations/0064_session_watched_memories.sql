-- issue #773 (docs/concepts/session-continuity.mdx, "Memory changes"): the ids and
-- last delivered states of the memories a session was shown. Nullable with no
-- default and no backfill: NULL means the run is not tracked, which is true of
-- every row written before this release and of every row an older hook opens.
--
-- LOCKS. ADD COLUMN takes ACCESS EXCLUSIVE on agent_sessions but is a
-- catalog-only change (no table rewrite). `SET LOCAL lock_timeout = '5s'` bounds
-- the wait, so a long transaction cannot make every hook call queue behind it
-- (as in 0060). A timeout rolls back the whole batch and the operator retries.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD COLUMN "watched_memories" jsonb;
