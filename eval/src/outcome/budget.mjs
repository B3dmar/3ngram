// SPDX-License-Identifier: Apache-2.0
// The spending cap. A run starts only if its own cap still fits under the total, and a run that
// reports no cost is charged its full cap, so a crash can never hide spending.

export function createBudget({ totalUsd, perRunUsd }) {
  for (const [name, value] of Object.entries({ totalUsd, perRunUsd })) {
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`)
  }
  let spent = 0
  return {
    perRunUsd,
    canStart: () => spent + perRunUsd <= totalUsd,
    charge(costUsd) {
      spent += costUsd ?? perRunUsd
    },
    spent: () => spent,
  }
}
