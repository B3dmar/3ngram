// SPDX-License-Identifier: Apache-2.0
// GET /api/v1/commitments/done-when — the commitments a local evidence check
// reads (issue #662, criterion 8): the caller's open and waiting commitments
// with a `doneWhen`, oldest `updatedAt` first, at most 25 per page.
// `3ngram-hook commitments check` makes one such read per run and keeps
// `nextCursor` for the next run. Authentication is mounted by restRouter
// before this child router.
//
// The query is parsed WHOLE and strict, so a misspelled key is a 400 rather
// than a silent first page. Read access is asserted before the read, as every
// memory-derived read does. The response is ids, statuses, the stored
// reference and a time: no topic or content. Nothing is logged here (hard
// rule 6); a failure is classified by `guard` from the error name alone.
import { type AccessGate, listCommitmentsToCheck } from '@3ngram/core'
import { doneWhenCheckQuerySchema, doneWhenCheckResponseSchema } from '@3ngram/schema'
import { Router } from 'express'
import { parseOutput } from '../output-validation.js'
import { guard, tenant } from './route-helpers.js'

export interface DoneWhenRouterOptions {
  access?: AccessGate | undefined
}

export function doneWhenRouter(options: DoneWhenRouterOptions): Router {
  const router = Router()

  router.get('/api/v1/commitments/done-when', (req, res) => {
    void guard('commitments.done-when', res, async () => {
      const query = doneWhenCheckQuerySchema.parse(req.query)
      if (options.access) await options.access.assertRead(tenant(req))
      const page = await listCommitmentsToCheck(tenant(req), query)
      res.status(200).json(parseOutput('commitments.done-when', doneWhenCheckResponseSchema, page))
    })
  })

  return router
}
