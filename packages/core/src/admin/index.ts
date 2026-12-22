// SPDX-License-Identifier: Apache-2.0
// consolidate.js + surfacing.js exports; biome organizeImports keeps these
// export statements sorted by source.
export {
  type ConsolidateOptions,
  type ConsolidateRepo,
  type ConsolidateResult,
  chooseProposedEdge,
  consolidate,
  DEFAULT_CONSOLIDATION_LIMIT,
  DEFAULT_CONSOLIDATION_SIMILARITY,
  dbConsolidateRepo,
} from './consolidate.js'
export {
  describeEnvironment,
  type EnvironmentReport,
  type EnvironmentStats,
  type InlineFacets,
} from './environment.js'
export {
  EvidenceStageRefusedError,
  type MemoryReferenceVerdict,
  memoryReferenceVerdict,
  type StageEvidenceOutcome,
  stageEvidenceProposal,
} from './evidence-proposals.js'
export {
  criteriaSha256,
  type ForgettingCriteriaDigestOptions,
  type ForgettingCriteriaShapeName,
  type ForgettingCriteriaShapeOverride,
} from './forgetting-judgment.js'
export {
  decidePairFromReading,
  extractGroundedQuote,
  type PairDecisionResult,
  type PairReadingInput,
  type PairRuleAction,
} from './forgetting-pair-rule.js'
export {
  dbForgettingRepo,
  type ForgettingCandidates,
  type ForgettingPassOptions,
  type ForgettingPassResult,
  type ForgettingRepo,
  type ForgettingStop,
  type ForgettingUsage,
  runForgettingPass,
} from './forgetting-pass.js'
export {
  type ForgettingSweepOptions,
  type ForgettingSweepResult,
  forgetAllTenants,
} from './forgetting-sweep.js'
export {
  dbGcClientsRepo,
  GC_CLIENT_IDLE_DAYS,
  GC_CODE_PURGE_BATCH,
  GC_CODE_PURGE_MAX_BATCHES,
  type GcClientsOptions,
  type GcClientsRepo,
  type GcClientsResult,
  garbageCollectClients,
} from './gc-clients.js'
export {
  type AllProposals,
  type AppliedProposalRow,
  acceptProposalAnyKind,
  applyProposal,
  type DecidedProposal,
  EpisodicSupersessionError,
  type FactProposalRecord,
  FactProposalSourceNotLiveError,
  listAllProposals,
  listProposals,
  ProposalNotFoundError,
  type ProposalRecord,
  type ProposalsListQuery,
  type ResolutionProposalRecord,
  RetentionProposalNotApplicableError,
  type RetentionProposalRecord,
  rejectProposal,
  rejectProposalAnyKind,
  SuccessorNotLiveError,
} from './proposals.js'
export {
  type EdgeProposalsPage,
  listEdgeProposalsPage,
  listProposalsPage,
  type MergedPage,
  mergeProposalStreams,
  type ProposalPosition,
  type ProposalsPage,
  type ProposalsPageQuery,
} from './proposals-page.js'
export {
  dbSessionSweepRepo,
  type SessionSweepOptions,
  type SessionSweepRepo,
  type SessionSweepResult,
  sweepSessions,
} from './session-sweep.js'
export {
  dbSurfacingRepo,
  expiryCutoff,
  LEGACY_SURFACING_POLICY,
  type SurfacingPolicy,
  type SurfacingRepo,
  type SurfacingResult,
  surface,
} from './surfacing.js'
