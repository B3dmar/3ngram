// SPDX-License-Identifier: Apache-2.0

// What the plugin received for the options that decide a read, and what it
// reads under. Including unscoped records needs a scope: without one the
// panel reads strictly (project records only) and says so, instead of
// asking the binary for a selection it refuses.

export type EffectiveOptions = {
  scope: string
  includeUnscoped: boolean
  github: boolean
  // include_unscoped arrived on with no scope, so the read ran without it.
  degraded: boolean
}

export const DEGRADED_NOTICE = 'Unscoped records need a scope; showing project records only.'

export function effectiveOptions(options: {
  scope?: unknown
  include_unscoped?: unknown
  github_evidence?: unknown
}): EffectiveOptions {
  const scope = typeof options.scope === 'string' ? options.scope.trim() : ''
  const requested = options.include_unscoped === true
  return {
    scope,
    includeUnscoped: requested && scope !== '',
    github: options.github_evidence === true,
    degraded: requested && scope === '',
  }
}

export function optionsLines(o: EffectiveOptions): string[] {
  return [
    `Options received: scope ${o.scope === '' ? '(none)' : o.scope} · include_unscoped ${o.degraded ? 'on, ignored without a scope' : o.includeUnscoped ? 'on' : 'off'} · github_evidence ${o.github ? 'on' : 'off'}`,
  ]
}
