import { expect, expectTypeOf, it } from 'vitest'

import { inspectFailure, type FailureReport } from './diagnostics.ts'
import {
  aborted,
  cleanupFailed,
  firstOf,
  left,
  rejected,
  suppressed,
} from './index.ts'

it('separates the primary failure from the releases without leaking payloads', () => {
  const secret = { _tag: 'Busy', name: 'Ada', invoice: 12n }
  const failure = suppressed(secret, [
    rejected(new Error('private')),
    { _tag: 'Jam', key: 'private' },
  ])
  const report = inspectFailure(failure)
  expectTypeOf(report).toEqualTypeOf<FailureReport>()
  secret._tag = 'Changed'
  expect(JSON.parse(JSON.stringify(report))).toEqual({
    primary: { kind: 'domain', tag: 'Busy' },
    cleanup: [
      { kind: 'rejected', tag: 'Rejected' },
      { kind: 'domain', tag: 'Jam' },
    ],
    truncated: false,
  })
  expect(inspectFailure(aborted(secret))).toEqual({
    primary: { kind: 'aborted', tag: 'Aborted' },
    cleanup: [],
    truncated: false,
  })
})

it('counts live incidents once across an aggregate and preserves equal independent causes', () => {
  const jam = { _tag: 'Jam' }
  const slip = left(cleanupFailed([jam]))
  const search = firstOf([
    slip,
    slip,
    left(suppressed({ _tag: 'Missing' }, [jam])),
  ])
  expect(search._tag).toBe('Left')
  if (search._tag === 'Right') return
  expect(inspectFailure(search.error)).toEqual({
    primary: {
      kind: 'aggregate',
      tag: 'AllFailed',
      errors: [null, null, { kind: 'domain', tag: 'Missing' }],
    },
    cleanup: [
      { kind: 'domain', tag: 'Jam' },
      { kind: 'domain', tag: 'Jam' },
    ],
    truncated: false,
  })
})

it('never runs getters, coercion or serialization hooks on application data', () => {
  let reads = 0
  const secret = {
    get _tag() {
      reads++
      return 'Secret'
    },
    toJSON() {
      reads++
    },
    toString() {
      reads++
    },
  }
  const revoked = Proxy.revocable([], {})
  revoked.revoke()
  for (const item of [secret, revoked.proxy, 42n, undefined, 'sensitive']) {
    expect(inspectFailure(item).primary).toEqual({ kind: 'unknown', tag: null })
  }
  expect(
    inspectFailure({ _tag: 'CleanupFailed', failures: revoked.proxy })
      .truncated,
  ).toBe(true)
  expect(reads).toBe(0)
})

it('bounds malformed and recursive input and reserves space for cleanup', () => {
  const errors: unknown[] = []
  const group = { _tag: 'ChecksFailed', errors }
  errors.push(group)
  const cyclic = inspectFailure(group)
  expect(cyclic.truncated).toBe(true)
  expect(JSON.stringify(cyclic).length).toBeLessThan(1000)
  errors.length = 1_000_000
  const report = inspectFailure(suppressed(group, [{ _tag: 'Jam' }]))
  expect(report.truncated).toBe(true)
  expect(report.cleanup).toEqual([{ kind: 'domain', tag: 'Jam' }])
  expect(inspectFailure({ _tag: 'x'.repeat(129) }).truncated).toBe(true)
})

it('summarizes standalone cleanup and bounded incident lists', () => {
  const close = cleanupFailed([{ _tag: 'Disconnect' }])
  expect(inspectFailure(close)).toEqual({
    primary: null,
    cleanup: [{ kind: 'domain', tag: 'Disconnect' }],
    truncated: false,
  })
  const failures = Array.from({ length: 65 }, () => ({ cause: rejected(42n) }))
  const report = inspectFailure({ _tag: 'CleanupFailed', failures })
  expect(report.cleanup).toHaveLength(64)
  expect(report.truncated).toBe(true)
})
