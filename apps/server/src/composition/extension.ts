// SPDX-License-Identifier: Apache-2.0
// The composition seam. The single injection point through which a private
// entrypoint attaches hosted-only capabilities to the Apache server. Generalizes
// the per-feature injection already shipped in app.ts: one port, injected at the
// composition root, carrying zero business logic into Apache transports (docs/concepts/architecture.mdx).
//
// The boundary is a REPO boundary: the hosted platform code lives in a separate
// PRIVATE repo (proprietary), not in this tree. With no extension present,
// createApp resolves `options.extension ?? noOpExtension`, so the self-host build
// runs fully unchanged. Only the private repo's entrypoint constructs a real
// Extension and injects it.
import type { AccessGate, ExportEnricher, Limits } from '@3ngram/core'
import type { ActAsResolver } from '@3ngram/core/auth'
import type { CapabilityDescriptor } from '@3ngram/schema'
import type { Express } from 'express'

export interface Extension {
  /** Hosted-only surfaces advertised by the capability document when injected. */
  readonly capabilities: readonly CapabilityDescriptor[]
  /**
   * Optional limits resolver. createApp validates and threads its billing-neutral
   * resource fields through REST/MCP writes, welcome provisioning, and OAuth
   * issuance, while tier/window continue into shared budget enforcement. Absent
   * fields are unlimited; the no-op self-host extension resolves `{}`. No plan
   * values or commercial policy live in this public contract.
   */
  resolveLimits?(userId: string): Promise<Limits>
  /**
   * Hosted-only access gate. When present, createApp threads it into BOTH metered
   * transports so hosted requests are gated by a real access policy. Absent
   * (self-host) the Apache `allowAllAccess` stands, so the self-host artifact gates
   * nothing on access (budget caps still apply). The private repo is the ONLY place
   * a real gate is constructed (no Apache package imports it).
   */
  access?: AccessGate
  /**
   * Hosted-only account-deletion hook. When present, createApp threads it into
   * account deletion so erasing a hosted account can run platform-specific cleanup
   * (e.g. external cancellation). Absent (self-host) deletion completes with no
   * extra work. The private repo is the ONLY place a real hook is constructed (no
   * Apache import).
   */
  onAccountDeletion?(userId: string): Promise<void>
  /**
   * Hosted-only GDPR-export enricher. When present, createApp threads it into the
   * export route so the archive includes extra platform-owned user rows. Absent
   * (self-host) the export omits them. The private repo is the ONLY place a real
   * enricher is constructed (no Apache import).
   */
  exportEnricher?: ExportEnricher
  /**
   * Hosted-only: the accounts a login may authorize an OAuth connector for,
   * besides itself (issue #506). createApp threads it into the consent POST,
   * which re-resolves the requested account through it after the credential
   * check. Absent (self-host), or returning nothing, a login authorizes only
   * itself, and it does that by sending no `account` at all: its own id is
   * refused unless the hook returns it. Who may act for whom is the
   * extension's data, never the engine's.
   *
   * Contract (issue #568):
   * - The hook returns only accounts whose email is verified. The engine
   *   checks that the chosen account is live (another account that is
   *   deleted or erased gets the same refusal and no code) and nothing else
   *   about it.
   * - Every answer reflects each withdrawal committed before the call: no
   *   cache, no lagging replica. A consent for another account asks twice,
   *   before and after the code is minted; a second answer without the
   *   account deletes that code.
   * - The engine does not ask again at refresh. When the deployment withdraws
   *   an account from a login it calls `revokeActorGrant(account, login)`
   *   from `@3ngram/core/auth` after the withdrawal has committed, not inside
   *   its transaction, and retries it until it succeeds: nothing in the
   *   engine ends that grant on a withdrawal. The call ends the login's
   *   grants on the account and no others.
   * - On an internal error, throw: no code reaches the client. An empty
   *   list reads as a withdrawal.
   */
  resolveActAs?: ActAsResolver
  /** Attach hosted-only routes/handlers to the server at the composition root. */
  register(app: Express): void
}

/** Apache default: advertises nothing and attaches nothing (self-host). */
export const noOpExtension: Extension = {
  capabilities: [],
  register() {},
}

/**
 * Base Apache capabilities — surfaces every deployment offers (self-host and
 * cloud alike), advertised in the capability document alongside any injected
 * hosted-only capabilities. Kept deliberately small: the open-core memory
 * surface is the one always-on capability the boundary scaffolding needs to
 * prove `base ∪ extension`. NO user/tenant content.
 */
export const baseCapabilities: readonly CapabilityDescriptor[] = [
  { name: 'memory.core', available: true, kind: 'rest' },
]
