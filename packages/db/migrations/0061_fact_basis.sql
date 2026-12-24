-- issue #436 (docs/concepts/fact-basis.mdx): a fact records how its writer knows
-- the value. facts.basis is nullable with no default and no backfill: NULL is
-- unknown. facts_basis_check is generated from factBasisSchema in @3ngram/schema.
--
-- LOCKS. Both statements take ACCESS EXCLUSIVE on facts, held until the
-- migration transaction commits. ADD COLUMN is a catalog-only change (no table
-- rewrite). ADD CONSTRAINT scans every facts row to validate the CHECK; all of
-- them hold NULL, which passes. The first statement, `SET LOCAL lock_timeout =
-- '5s'`, bounds the wait for that lock, so a long transaction on facts cannot
-- make all traffic queue behind this ALTER (as in 0060). A timeout fails and
-- rolls back the whole batch, nothing is half applied, and the operator just
-- retries.
--
-- HAND-EDITED. drizzle-kit also emitted the removal of the agent_sessions
-- closer and triage objects that the Drizzle schema no longer lists (issue
-- #728). Those statements were deleted: a later release writes them by hand.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "facts" ADD COLUMN "basis" text;--> statement-breakpoint
ALTER TABLE "facts" ADD CONSTRAINT "facts_basis_check" CHECK ("facts"."basis" IN ('stated', 'observed', 'inferred'));
