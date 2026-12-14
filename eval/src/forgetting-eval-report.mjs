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

/** The bar's conditions, each `met` or `not met`; the overall verdict only when asserted. */
function formatBar(barEvidence) {
  const verdict = (met) => (met ? 'met' : 'not met')
  return [
    `bar diagnostics, all items whatever their split (provenance: ${barEvidence.provenance}):`,
    `  archive ${cell(barEvidence.archive)}, needs >= ${barEvidence.bar.archivePrecision} over >= ${barEvidence.bar.minArchiveProposals}: ${verdict(barEvidence.met.archive)}`,
    `  episodic collapses ${barEvidence.recurringEpisodicCollapses}, needs ${barEvidence.bar.recurringEpisodicCollapses}: ${verdict(barEvidence.met.recurringEpisodicCollapses)}`,
    barEvidence.met.overall === null
      ? '  bar overall: not evaluated (personal evidence not asserted)'
      : `  bar overall (report-only, enables nothing): ${verdict(barEvidence.met.overall)}`,
  ]
}

function formatFrozenSection(thresholds, barEvidence) {
  const lines = [
    '',
    `frozen thresholds (calibration ${thresholds.source.sha256.slice(0, 12)}, model ${thresholds.model}): ${formatActions(thresholds.frozen)}`,
  ]
  if (barEvidence) lines.push(...formatBar(barEvidence))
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

const vetoLabel = (veto) => (veto === null ? 'none (the rule proposes nothing)' : veto.toFixed(2))

function formatQuietHeader(m) {
  const q = m.quietProject
  const slices = Object.entries(m.golden.bySlice)
    .map(([s, n]) => `${s} ${n}`)
    .join(', ')
  const verdicts = Object.entries(q.verdicts)
    .map(([a, n]) => `${a} ${n}`)
    .join(', ')
  return [
    `forgetting eval, ${m.rule} rule (report-only, not gated): mode ${m.mode}, model ${m.model ?? 'n/a'}`,
    `golden ${m.golden.sha256.slice(0, 12)}${m.golden.fixture ? ' (the pinned fixture)' : ''}: ${m.golden.memories} memories, ${m.golden.labels} labels (${slices})`,
    `rule: ${q.rule.candidateTypes.join(', ')} stale over ${q.rule.staleDays} days, project quiet ${q.rule.quietDays}+ days: ${q.candidates} candidates`,
    `judge: items ${m.pass.items}, batches ${m.pass.batches}, skipped ${m.pass.skipped}; verdicts ${verdicts || 'none'}; criteria ${q.criteriaSha256?.slice(0, 12) ?? 'n/a'}`,
  ]
}

// Four places, so a ratio just under the rule's 0.97 (32/33 = 0.9697) never prints as 0.970.
const cell4 = (p) =>
  p.precision === null ? '-' : `${p.precision.toFixed(4)} (${p.correct}/${p.proposed})`

function formatQuietSweep(m) {
  const q = m.quietProject
  const use = m.golden.fixture ? 'selection input' : 'diagnostic only, never a selection'
  const { minPrecision, minProposals } = q.selection
  const lines = [
    '',
    `veto sweep (${use}; archive precision, correct/proposals):`,
    `qualifies: archive precision >= ${minPrecision} over >= ${minProposals}, on the unrounded ratio`,
    `  ${col('veto', 6)}${col('archive', 17)}${col('qualifies', 11)}${col('vetoed', 8)}${col('superseded', 12)}unjudged`,
  ]
  for (const row of q.sweep) {
    const qualifies = row.qualifies ? 'yes' : 'no'
    lines.push(
      `  ${col(row.veto.toFixed(2), 6)}${col(cell4(row), 17)}${col(qualifies, 11)}${col(row.vetoed, 8)}${col(row.superseded, 12)}${row.unjudged}`,
    )
  }
  if (m.selected) {
    const rule = `highest veto at >= ${q.selection.minPrecision} over >= ${q.selection.minProposals}`
    lines.push('', `selected by the pre-registered rule (${rule}): ${vetoLabel(m.selected.veto)}`)
  }
  return lines
}

function formatQuietFrozen(m) {
  const { frozen, scoring: s } = m.quietProject
  const projects = Object.entries(s.perProject.counts)
    .map(([k, n]) => `${k} ${n}`)
    .join(', ')
  const lines = [
    '',
    `frozen veto ${vetoLabel(frozen.veto)} (fixture ${frozen.source.sha256.slice(0, 12)}, model ${frozen.model}):`,
    `  archive proposals ${s.archive.proposed}, correct ${s.archive.correct}, precision ${cell(s.archive)}; vetoed ${s.vetoed}, superseded ${s.superseded}, unjudged ${s.unjudged}`,
    `  proposals per project (anonymous): ${projects || 'none'}; largest share ${s.perProject.largestShare ?? '-'}`,
  ]
  if (m.barEvidence) lines.push(...formatBar(m.barEvidence))
  return lines
}

/** The quiet-project rule's report: counts, hashes and scores only, projects anonymous. */
export function formatQuietReport(m) {
  const tail = m.quietProject.frozen ? formatQuietFrozen(m) : formatQuietSweep(m)
  return [...formatQuietHeader(m), ...tail].join('\n')
}

/** The compact table the CLI prints. Ids, counts and scores only. */
export function formatReport(m) {
  if (m.rule !== undefined) return formatQuietReport(m)
  const lines = [...formatHeader(m), ...formatSplits(m.splits)]
  const tail = m.thresholds.frozen
    ? formatFrozenSection(m.thresholds, m.barEvidence)
    : formatSweepSection(m.thresholds, m.golden.calibration, m.selected)
  lines.push(...tail)
  return lines.join('\n')
}
