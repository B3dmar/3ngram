-- issue #662: commitments get an explicit done-condition, and a local checker
-- stages a resolution proposal when that condition's evidence says done.
--
-- commitments.done_when: a GitHub issue/PR URL or the memory id of a
-- commitment or blocker (`doneWhenSchema` in @3ngram/schema). Nullable, so
-- adding it rewrites nothing.
--
-- resolution_proposals gains a second producer. `source` is 'closer' for every
-- existing row (a constant default, so no rewrite). Closer rows keep their
-- session run and probability; evidence rows have neither and carry the
-- reference, the observed done state and when it was observed instead, held by
-- one CHECK per column generated from RESOLUTION_PROPOSAL_FIELDS_BY_SOURCE.
-- Every existing row is a closer row with both columns set, so the CHECKs
-- validate. resolution_proposals_evidence_uq keeps a rejected evidence proposal
-- from being staged again for the same (commitment, reference, state).
ALTER TABLE "resolution_proposals" ALTER COLUMN "session_run_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "resolution_proposals" ALTER COLUMN "probability" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "commitments" ADD COLUMN "done_when" text;--> statement-breakpoint
ALTER TABLE "resolution_proposals" ADD COLUMN "source" text DEFAULT 'closer' NOT NULL;--> statement-breakpoint
ALTER TABLE "resolution_proposals" ADD COLUMN "evidence_reference" text;--> statement-breakpoint
ALTER TABLE "resolution_proposals" ADD COLUMN "evidence_state" text;--> statement-breakpoint
ALTER TABLE "resolution_proposals" ADD COLUMN "evidence_observed_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "resolution_proposals_evidence_uq" ON "resolution_proposals" USING btree ("user_id","memory_id","evidence_reference","evidence_state") WHERE source = 'evidence';--> statement-breakpoint
ALTER TABLE "commitments" ADD CONSTRAINT "commitments_done_when_length_check" CHECK (char_length("commitments"."done_when") BETWEEN 1 AND 300);--> statement-breakpoint
ALTER TABLE "resolution_proposals" ADD CONSTRAINT "resolution_proposals_source_check" CHECK ("resolution_proposals"."source" IN ('closer', 'evidence'));--> statement-breakpoint
ALTER TABLE "resolution_proposals" ADD CONSTRAINT "resolution_proposals_evidence_state_check" CHECK ("resolution_proposals"."evidence_state" IN ('merged', 'completed', 'resolved'));--> statement-breakpoint
ALTER TABLE "resolution_proposals" ADD CONSTRAINT "resolution_proposals_evidence_reference_length_check" CHECK (char_length("resolution_proposals"."evidence_reference") BETWEEN 1 AND 300);--> statement-breakpoint
ALTER TABLE "resolution_proposals" ADD CONSTRAINT "resolution_proposals_session_run_by_source_check" CHECK ((("resolution_proposals"."source" = 'closer' AND "resolution_proposals"."session_run_id" IS NOT NULL) OR ("resolution_proposals"."source" = 'evidence' AND "resolution_proposals"."session_run_id" IS NULL)));--> statement-breakpoint
ALTER TABLE "resolution_proposals" ADD CONSTRAINT "resolution_proposals_probability_by_source_check" CHECK ((("resolution_proposals"."source" = 'closer' AND "resolution_proposals"."probability" IS NOT NULL) OR ("resolution_proposals"."source" = 'evidence' AND "resolution_proposals"."probability" IS NULL)));--> statement-breakpoint
ALTER TABLE "resolution_proposals" ADD CONSTRAINT "resolution_proposals_evidence_reference_by_source_check" CHECK ((("resolution_proposals"."source" = 'closer' AND "resolution_proposals"."evidence_reference" IS NULL) OR ("resolution_proposals"."source" = 'evidence')));--> statement-breakpoint
ALTER TABLE "resolution_proposals" ADD CONSTRAINT "resolution_proposals_evidence_state_by_source_check" CHECK ((("resolution_proposals"."source" = 'closer' AND "resolution_proposals"."evidence_state" IS NULL) OR ("resolution_proposals"."source" = 'evidence' AND "resolution_proposals"."evidence_state" IS NOT NULL)));--> statement-breakpoint
ALTER TABLE "resolution_proposals" ADD CONSTRAINT "resolution_proposals_evidence_observed_at_by_source_check" CHECK ((("resolution_proposals"."source" = 'closer' AND "resolution_proposals"."evidence_observed_at" IS NULL) OR ("resolution_proposals"."source" = 'evidence' AND "resolution_proposals"."evidence_observed_at" IS NOT NULL)));