/** A payload-free description of one failure. Aggregate slots keep input order.
 * A null slot means that input had only cleanup failures.
 */
export type FailureSummary =
  | { readonly kind: 'domain'; readonly tag: string }
  | { readonly kind: 'aborted'; readonly tag: 'Aborted' }
  | { readonly kind: 'rejected'; readonly tag: 'Rejected' }
  | { readonly kind: 'unknown'; readonly tag: null }
  | {
      readonly kind: 'aggregate'
      readonly tag: 'AllFailed' | 'ChecksFailed'
      readonly errors: readonly (FailureSummary | null)[]
    }

/** A bounded JSON diagnostic. A null primary means cleanup failed after success. */
export type FailureReport = {
  readonly primary: FailureSummary | null
  /** One entry per distinct incident, in reporting order. */
  readonly cleanup: readonly FailureSummary[]
  /** An inspection limit or malformed collection prevented a full traversal. */
  readonly truncated: boolean
}

const limit = 64

function lengthOf(value: unknown): number | undefined {
  try {
    if (Array.isArray(value)) {
      const length = field(value, 'length')
      if (
        typeof length === 'number' &&
        Number.isSafeInteger(length) &&
        length >= 0
      )
        return length
    }
  } catch {
    // Array.isArray can fail on a revoked proxy.
  }
  return undefined
}

/**
 * Summarize the error of a Left for logs or storage. Report cleanup once
 * even if a join carried the same incident through several branches.
 * Only own string tags are copied. Keep tags free of private data.
 *
 * @param error - The failure payload, for example `result.error`.
 * @returns A detached JSON value with the primary failure, cleanup and
 * a truncation flag. Each of the primary and cleanup trees has a
 * 64-node budget. At most 64 incident slots and eight levels are inspected.
 * Tags longer than 128 code units are omitted.
 *
 * @example
 * ```ts
 * import { inspectFailure } from '@big-time/yeet/diagnostics'
 * const error = suppressed({ _tag: 'Busy' }, [{ _tag: 'Jam' }])
 * const report = inspectFailure(error)
 * // report.primary?.tag is 'Busy', report.cleanup[0]?.tag is 'Jam'
 * ```
 */
export function inspectFailure(error: unknown): FailureReport {
  // A join may expose the same incidents on its envelope and its inputs.
  // Read the envelope first. Keep equal causes from independent releases.
  let incidents: Set<object> | undefined
  const cleanup: FailureSummary[] = []
  let truncated = false
  let remaining = limit
  let slots = limit

  function incomplete(): FailureSummary {
    truncated = true
    return { kind: 'unknown', tag: null }
  }

  function collect(list: unknown) {
    const length = lengthOf(list)
    if (!length) {
      truncated = true
      return
    }
    for (let i = 0; i < length; i++) {
      if (!slots) {
        truncated = true
        break
      }
      slots--
      const entry = field(list, String(i))
      if (typeof entry === 'object' && entry !== null) {
        incidents ??= new Set<object>()
        incidents.add(entry)
      } else truncated = true
    }
  }

  function visit(value: unknown, depth: number): FailureSummary | null {
    if (depth >= 8 || remaining === 0) return incomplete()
    remaining--
    const tag = field(value, '_tag')
    if (typeof tag !== 'string') return { kind: 'unknown', tag: null }
    if (tag.length > 128) return incomplete()
    switch (tag) {
      case 'Suppressed':
        collect(field(value, 'suppressed'))
        return visit(field(value, 'error'), depth + 1)
      case 'CleanupFailed':
        collect(field(value, 'failures'))
        return null
      case 'Rejected':
        return { kind: 'rejected', tag }
      case 'Aborted':
        return { kind: 'aborted', tag }
      case 'AllFailed':
      case 'ChecksFailed': {
        const list = field(value, 'errors')
        const length = lengthOf(list)
        if (length === undefined) return incomplete()
        const errors: (FailureSummary | null)[] = []
        for (let i = 0; i < length; i++) {
          if (!remaining || depth + 1 >= 8) {
            truncated = true
            break
          }
          errors.push(visit(field(list, String(i)), depth + 1))
        }
        return { kind: 'aggregate', tag, errors }
      }
      default:
        return { kind: 'domain', tag }
    }
  }

  const primary = visit(error, 0)
  if (!incidents) return { primary, cleanup, truncated }
  // A large aggregate must never crowd out its cleanup.
  remaining = limit
  for (const entry of incidents) {
    if (!remaining) {
      truncated = true
      break
    }
    const summary = visit(field(entry, 'cause'), 0)
    if (summary) cleanup.push(summary)
  }
  return { primary, cleanup, truncated }
}

// Never invoke an application's error getters, toString or serialization hooks.
export function field(value: unknown, key: string): unknown {
  try {
    if (value !== null && typeof value === 'object')
      return Object.getOwnPropertyDescriptor(value, key)?.value
  } catch {
    // Revoked proxies and opaque outcomes have no readable tag.
  }
  return undefined
}
