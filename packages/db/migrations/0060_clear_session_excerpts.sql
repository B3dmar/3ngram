-- issue #673, closer deprecation step 3 (v1.19.0): NULL every stored
-- `agent_sessions.last_message_excerpt`. The column itself is NOT dropped here.
--
-- WHY CLEAR, NOT DROP. The excerpt was user/assistant text with exactly one
-- reader, the session closer, which this release removes. v1.19.0 code no longer
-- lists the column in the Drizzle table, but the migration runs BEFORE the
-- server and workers deploy (about 30-60 minutes earlier), so the v1.18.0 code
-- still runs against this schema for a while. Dropping the column now would break
-- that code's reads of it; leaving the values would keep user text that nothing
-- uses. So this release clears the values and v1.20.0 drops the column, once
-- no v1.18.0 process can be running. v1.18.0 never writes the column (the
-- heartbeat ignores it since step 2); its account erasure may still write the
-- constant '[erased]' marker during the window, which is not user text.
--
-- WHY RLS IS SWITCHED OFF FOR THE UPDATE. `agent_sessions` has FORCE ROW LEVEL
-- SECURITY (0032) and its tenant_isolation policy matches no row while
-- `app.user_id` is unset, which it is here. Unless the migrating role is a
-- superuser or BYPASSRLS, a plain owner UPDATE would silently touch ZERO rows
-- and the migration would "succeed" with every excerpt still stored. So FORCE is
-- dropped for the UPDATE (the owner is then exempt, as it is for any table
-- without FORCE), a check fails the whole migration if any value survives, and
-- FORCE is restored. drizzle's migrator runs every pending migration in ONE
-- transaction, so a failure rolls all of it back, FORCE included, and a
-- successful run never exposes the table without FORCE to another session.
--
-- LOCKS. Each ALTER TABLE takes ACCESS EXCLUSIVE on agent_sessions, held until
-- the migration transaction commits. The UPDATE touches only rows that still hold
-- an excerpt (the sweep already cleared those of every closed row), so the
-- window is short; hook traffic to agent_sessions queues behind it. The first
-- statement, `SET LOCAL lock_timeout = '5s'`, bounds the wait for that lock, so a
-- long transaction on agent_sessions cannot make every hook heartbeat queue
-- behind this ALTER (0052 and the 1.15.0 notes advise the same by hand). SET
-- LOCAL lasts only until the migrator's single transaction commits or rolls
-- back, so it also covers any migration applied after this one in the same
-- batch. A timeout fails and rolls back the WHOLE batch, nothing is half
-- applied, and the operator just retries.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "agent_sessions" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
UPDATE "agent_sessions" SET "last_message_excerpt" = NULL WHERE "last_message_excerpt" IS NOT NULL;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "agent_sessions" WHERE "last_message_excerpt" IS NOT NULL) THEN
    RAISE EXCEPTION 'migration 0060: agent_sessions.last_message_excerpt still holds values after the clear';
  END IF;
END
$$;--> statement-breakpoint
ALTER TABLE "agent_sessions" FORCE ROW LEVEL SECURITY;
