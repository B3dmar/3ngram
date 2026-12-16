// SPDX-License-Identifier: Apache-2.0
// POST /api/v1/resolution-proposals/evidence (issue #662, criteria 5 and 6): a
// local checker that observed a commitment's `doneWhen` reference in its done
// state stages a resolution proposal for the owner to review. Authentication is
// mounted by restRouter before this child router; the refusals, the memory read
// and the one-at-a-time rules are core's. This route parses, calls and shapes.
//
// The body is parsed WHOLE through its strict schema, so an unknown key is a
// 400. Logs stay ids and codes: the reference is the owner's `doneWhen` and
// never enters one (hard rule 6).
import { type AccessGate, stageEvidenceProposal } from '@3ngram/core'
import {
  stageEvidenceProposalBodySchema,
  stageEvidenceProposalResponseSchema,
} from '@3ngram/schema'
import { Router } from 'express'
import { parseOutput } from '../output-validation.js'
import { toResolutionProposalOutput } from '../resolution-proposal-output.js'
import { guard, tenant } from './route-helpers.js'

export interface EvidenceRouterOptions {
  /** Access gate — asserts write access. Undefined → no guard (test/back-compat). */
  access?: AccessGate | undefined
}

export function evidenceRouter(options: EvidenceRouterOptions): Router {
  const router = Router()

  // 200 with `outcome`: staged, pending (a proposal of either source was already
  // waiting) or decided (this observation was proposed and decided before).
  router.post('/api/v1/resolution-proposals/evidence', (req, res) => {
    void guard('resolution-proposals.evidence', res, async () => {
      const input = stageEvidenceProposalBodySchema.parse(req.body)
      // ACCESS GUARD: staging WRITES a proposal row, so write access is asserted
      // before any read (self-host allowAllAccess allows all).
      if (options.access) await options.access.assertWrite(tenant(req))
      const result = await stageEvidenceProposal(tenant(req), input)
      const body = parseOutput(
        'resolution-proposals.evidence',
        stageEvidenceProposalResponseSchema,
        { outcome: result.outcome, proposal: toResolutionProposalOutput(result.proposal) },
      )
      res.status(200).json(body)
    })
  })

  return router
}
