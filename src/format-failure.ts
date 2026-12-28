import { inspect } from 'node:util'

import type { CheckError, Decision } from './testing.ts'

import { isEither } from './either.ts'

type Failure = CheckError<unknown, unknown, unknown>

// Keep a bad label or a long receipt from taking over the terminal.
function line(text: string) {
  const clean = text.replace(
    /[\p{Cc}\p{Zl}\p{Zp}]/gu,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
  return clean.length <= 160 ? clean : `${clean.slice(0, 159)}…`
}

function preview(value: unknown) {
  return line(
    inspect(value, {
      colors: false,
      compact: true,
      breakLength: Infinity,
      depth: 2,
      maxArrayLength: 8,
      maxStringLength: 100,
      customInspect: false,
      getters: false,
    }),
  )
}

function field(value: unknown, key: string): unknown {
  if (value === null || typeof value !== 'object') return undefined
  const data: unknown = Object.getOwnPropertyDescriptor(value, key)?.value
  return data
}

function observation(record: unknown, key: string, focus?: number) {
  if (!Object.prototype.propertyIsEnumerable.call(record, key))
    return '<missing>'
  const value = field(record, key)
  if (isEither(value))
    return value._tag === 'Left'
      ? `Left(${preview(value.error)})`
      : `Right(${preview(value.value)})`
  if (focus === undefined || !Array.isArray(value)) return preview(value)
  if (focus >= value.length) return '<end of log>'
  return Object.hasOwn(value, focus)
    ? preview(field(value, String(focus)))
    : '<empty slot>'
}

function describe(error: unknown, outcome?: unknown): string {
  const tag = field(error, '_tag')
  if (typeof tag !== 'string')
    return typeof error === 'string' ? line(error) : 'Invariant failed'
  const index = field(error, 'index')
  const actual = field(error, 'actual')
  if (tag.startsWith('Changed:') && actual && typeof actual === 'object') {
    const key = tag.slice('Changed:'.length)
    const at = typeof index === 'number' ? index : undefined
    const long = [field(outcome, key), field(actual, key)].some(
      (v) => Array.isArray(v) && v.length > 8,
    )
    const focus = long ? at : undefined
    return [
      line(tag) + (at === undefined ? '' : ` · index ${at}`),
      `  reference  ${observation(outcome, key, focus)}`,
      `  candidate  ${observation(actual, key, focus)}`,
    ].join('\n')
  }
  if (tag === 'Rejected') {
    const cause = field(error, 'cause')
    const message = typeof cause === 'string' ? cause : field(cause, 'message')
    return typeof message === 'string' ? `Rejected · ${line(message)}` : tag
  }
  const runs = field(error, 'runs')
  if (tag === 'Limit' && typeof runs === 'number')
    return `Limit · search stopped after ${count(runs, 'run')}`
  if (typeof index !== 'number') return line(tag)
  if (tag === 'Limit') return `Limit · stopped before decision ${index + 1}`
  if (tag === 'Blocked')
    return `Blocked · no work enabled at decision ${index + 1}`
  if (tag !== 'Diverged') return line(tag)
  const expected = field(error, 'expected')
  const enabled = field(error, 'enabled')
  const selected = field(expected, 'selected')
  return [
    `Diverged · decision ${index + 1}`,
    `  expected   ${expected ? preview(field(expected, 'enabled')) : '<end of replay>'}`,
    `  enabled    ${preview(enabled)}`,
    ...(typeof selected === 'string' ? [`  selected   ${line(selected)}`] : []),
  ].join('\n')
}

function count(n: number, unit: string) {
  return `${n} ${unit}${n === 1 ? '' : 's'}`
}

function path(decisions: readonly Decision[], start: number) {
  const steps = decisions.slice(start, start + 4).map((d) => line(d.selected))
  if (start + 4 < decisions.length) steps.push('…')
  return steps.join(' → ')
}

/**
 * Summarize a failed schedule, invariant or comparison without rerunning it.
 * A comparison can print values from the changed field. Use synthetic data
 * when sharing reports. Decision numbers start at one and log indices at zero.
 *
 * @param failure - The error from a Left returned by schedule, checkSchedules or compareSchedules.
 * @returns A terminal-friendly summary, including a passing alternative when available.
 *
 * @example
 * ```ts
 * const report = await compareSchedules(
 *   async () => ({ charges: [70] }),
 *   async () => ({ charges: [70, 70] }),
 * )
 * if (report._tag === 'Left') console.log(formatFailure(report.error))
 * ```
 */
export function formatFailure(failure: Failure): string {
  try {
    if (failure._tag !== 'Violation') return describe(failure)
    const {
      error,
      outcome,
      replay: { decisions },
      contrast,
      shrinkRuns,
      seed,
    } = failure
    const lines = [describe(error, outcome)]
    const passing = contrast?.passing
    if (passing) {
      const { index } = passing
      lines.push('', `Decision ${index + 1}`)
      if (index) {
        const shared = decisions
          .slice(Math.max(0, index - 4), index)
          .map((d) => line(d.selected))
        if (index > 4) shared.unshift('…')
        lines.push(`  shared     ${shared.join(' → ')}`)
      }
      lines.push(
        `  failing    ${path(decisions, index)}`,
        `  passing    ${path(passing.replay.decisions, index)}`,
      )
    } else {
      if (decisions.length) lines.push(`  schedule   ${path(decisions, 0)}`)
      if (contrast)
        lines.push(
          contrast.stopped
            ? `Contrast stopped · ${describe(contrast.stopped)}`
            : contrast.limitReached
              ? 'Contrast limit reached'
              : 'No passing neighbor found',
        )
    }
    const stats = [`run ${failure.runs}`, count(decisions.length, 'decision')]
    if (seed !== undefined) stats.push(`seed ${seed}`)
    if (shrinkRuns !== undefined)
      stats.push(
        count(shrinkRuns, 'shrink trial') +
          (failure.shrinkLimitReached ? ' (limit reached)' : ''),
      )
    if (contrast) stats.push(count(contrast.runs, 'contrast'))
    return [...lines, '', stats.join(' · ')].join('\n')
  } catch {
    // User-supplied invariant errors can include revoked proxies.
    return 'Unable to display failure'
  }
}
