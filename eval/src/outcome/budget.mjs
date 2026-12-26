// SPDX-License-Identifier: Apache-2.0
// The spending cap. Claude Code checks a run's own cap only after each response, so a run can pass
// it by one response. The budget therefore reserves the larger of that cap and the dearest run so
// far before it lets another start. A run that reports no cost is charged its full cap, so a crash
// can never hide spending.

export function createBudget({ totalUsd, perRunUsd }) {
  for (const [name, value] of Object.entries({ totalUsd, perRunUsd })) {
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`)
  }
  let spent = 0
  let dearest = perRunUsd
  return {
    perRunUsd,
    canStart: () => spent + dearest <= totalUsd,
    charge(costUsd) {
      const cost = costUsd ?? perRunUsd
      spent += cost
      dearest = Math.max(dearest, cost)
    },
    spent: () => spent,
  }
}
