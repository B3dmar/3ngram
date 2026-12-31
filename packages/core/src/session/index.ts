// SPDX-License-Identifier: Apache-2.0
// Agent-session bookkeeping facade (docs/concepts/session-continuity.mdx).
export {
  AccountDeletedError,
  AgentSessionNotFoundError,
  AgentSessionParamsConflictError,
  type AgentSessionRecord,
  type AgentSessionRunRead,
  type CloseSessionResult,
  closeAgentSession,
  getAgentSession,
  getAgentSessionRun,
  type HeartbeatSessionResult,
  heartbeatAgentSession,
  type OpenSessionResult,
  openAgentSession,
  type SessionChangesResult,
  type SessionClockOptions,
  takeAgentSessionChanges,
} from './lifecycle.js'
