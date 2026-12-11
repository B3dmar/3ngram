// SPDX-License-Identifier: Apache-2.0
// Compact CLI report formatter for the report-only forgetting-pass eval harness.
// Observability (hard rule 6): ids, counts, hashes and scores only; never print
// memory topic or content strings.

const cell = (p) =>
  p.precision === null ? '-' : `${p.precision.toFixed(3)} (${p.correct}/${p.proposed})`
const col = (s, w) => String(s).padEnd(w)
const formatActions = (t) =>
  ['archive', 'supersede', 'conflict'].map((a) => `${a} ${t[a] ?? 'none'}`).join(', ')

function formatHeader(m) {
  const slices = Object.entries(m.golden.bySlice)
    .map(([s, n]) => `${s} ${n}`)
    .join(', ')
  return [
    `forgetting eval (report-only, not gated): mode ${m.mode}, model ${m.model ?? 'n/a'}`,
    `golden ${m.golden.sha256.slice(0, 12)}: ${m.golden.memories} memories, ${m.golden.labels} labels (${slices})`,
    `pass${m.thresholds.frozen ? ' (built-in thresholds)' : ''}: items ${m.pass.items}, batches ${m.pass.batches}, proposed ${m.pass.proposed}, dismissed ${m.pass.dismissed}, skipped ${m.pass.skipped}`,
    `verdicts: ${m.verdicts.total} total, ${m.verdicts.proposed} proposed, ${m.verdicts.dismissed} below threshold, ${m.verdicts.keep} keep`,
  ]
}

function formatSplits(splits) {
  const lines = [
    '',
    `${col('split', 8)}${col('archive', 14)}${col('supersede', 14)}${col('combined', 14)}${col('conflict', 14)}${col('keep-rate', 12)}${col('collapses', 10)}ece`,
  ]
  for (const [name, s] of Object.entries(splits)) {
    const keep =
      s.keepRate.rate === null
        ? '-'
        : `${s.keepRate.rate.toFixed(2)} (${s.keepRate.kept}/${s.keepRate.stillValid})`
    lines.push(
      `${col(name, 8)}${col(cell(s.precision.archive), 14)}${col(cell(s.precision.supersede), 14)}${col(cell(s.precision.combined), 14)}${col(cell(s.precision.conflict), 14)}${col(keep, 12)}${col(s.falseCollapses.count, 10)}${s.ece.value ?? '-'}`,
    )
  }
  lines.push('', 'by type (all):')
  for (const [type, actions] of Object.entries(splits.all.precision.byType)) {
    const parts = Object.entries(actions).map(([a, p]) => `${a} ${cell(p)}`)
    lines.push(`  ${col(type, 12)}${parts.join('  ')}`)
  }
  return lines
}

function formatFrozenSection(thresholds, barEvidence) {
  const lines = [
    '',
    `frozen thresholds (calibration ${thresholds.source.sha256.slice(0, 12)}, model ${thresholds.model}): ${formatActions(thresholds.frozen)}`,
  ]
  if (barEvidence) {
    const verdict = (met) => (met ? 'met' : 'not met')
    lines.push(
      `bar diagnostics, all items whatever their split (provenance: ${barEvidence.provenance}):`,
      `  archive ${cell(barEvidence.archive)}, needs >= ${barEvidence.bar.archivePrecision} over >= ${barEvidence.bar.minArchiveProposals}: ${verdict(barEvidence.met.archive)}`,
      `  episodic collapses ${barEvidence.recurringEpisodicCollapses}, needs ${barEvidence.bar.recurringEpisodicCollapses}: ${verdict(barEvidence.met.recurringEpisodicCollapses)}`,
      barEvidence.met.overall === null
        ? '  bar overall: not evaluated (personal evidence not asserted)'
        : `  bar overall (report-only, enables nothing): ${verdict(barEvidence.met.overall)}`,
    )
  }
  return lines
}

function formatSweepSection(thresholds, calibration, selected) {
  const use = calibration ? 'selection input' : 'diagnostic only, never a selection'
  const lines = [
    '',
    `threshold sweep on the ${thresholds.split} split (${use}; precision, correct/proposals):`,
    `  left out of the sweep: ${thresholds.excludedSlices.join(', ')} (production never sends these rows)`,
    `  ${col('t', 6)}${col('archive', 16)}${col('supersede', 16)}conflict`,
  ]
  for (const [i, row] of thresholds.archive.entries()) {
    const at = (a) => cell(thresholds[a][i])
    lines.push(
      `  ${col(row.threshold.toFixed(2), 6)}${col(at('archive'), 16)}${col(at('supersede'), 16)}${at('conflict')}`,
    )
  }
  if (selected) lines.push('', `selected by the pre-registered rule: ${formatActions(selected)}`)
  return lines
}

/** The compact table the CLI prints. Ids, counts and scores only. */
export function formatReport(m) {
  const lines = [...formatHeader(m), ...formatSplits(m.splits)]
  const tail = m.thresholds.frozen
    ? formatFrozenSection(m.thresholds, m.barEvidence)
    : formatSweepSection(m.thresholds, m.golden.calibration, m.selected)
  lines.push(...tail)
  return lines.join('\n')
}
