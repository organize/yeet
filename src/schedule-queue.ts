import type { Controls } from './schedule.ts'

import { type Clock, milliseconds } from './clock.ts'
import { delegable, type DelegablePromise } from './delegable-promise.ts'
import { isEither, type Either } from './either.ts'

// Test the whole union. A mixed choice has no safe delegation protocol.
export type Selection<T> = [T] extends [Either<unknown, unknown>]
  ? DelegablePromise<T>
  : Promise<Awaited<T>>

type Timer = { at: number; fire: () => void }
type Choice = { count: number; resolve: (index: number) => void }

// Gate names end in #n. Timer and fault names have distinct suffixes so
// even a user label that looks like a timer cannot shadow a decision.
/**
 * Track pending gates, choices and timers for a single deterministic run.
 *
 * @example
 * ```ts
 * await schedule(async ({ gate }) => gate("commit"))
 * ```
 */
export class ScheduleQueue implements Clock {
  now = 0
  #timers = new Map<string, Timer>()
  #counts = new Map<string, number>()
  #gates = new Map<string, () => void>()
  #choices = new Map<number, Choice>()
  #choiceId = 0
  #remaining: number
  #drain: number | undefined

  constructor(maxFaults: number = Infinity) {
    this.#remaining = maxFaults
  }

  #name(label: string) {
    const n = (this.#counts.get(label) ?? 0) + 1
    this.#counts.set(label, n)
    return `${label}#${n}`
  }

  gate: Controls['gate'] = async (label) => {
    if (this.#drain !== undefined && this.#drain-- > 0) return
    return new Promise<void>((resolve) =>
      this.#gates.set(this.#name(label), resolve),
    )
  }

  set(
    kind: 'deadline' | 'backoff' | 'sleep',
    ms: number,
    fire: () => void,
  ): () => void {
    const at = this.now + ms
    if (!Number.isSafeInteger(ms) || ms < 0 || !Number.isSafeInteger(at))
      throw new RangeError('Expected a non-negative safe integer delay')
    if (this.#drain !== undefined && this.#drain-- > 0) {
      queueMicrotask(fire)
      return () => {}
    }
    const key = `${this.#name(`${kind} timer`)} at ${at}ms`
    this.#timers.set(key, { at, fire })
    return () => {
      this.#timers.delete(key)
    }
  }

  sleep: Controls['sleep'] = async (ms, signal) => {
    if (signal?.aborted) return
    return new Promise<void>((resolve) => {
      const cancel = this.set('sleep', milliseconds(ms), finish)
      function finish() {
        cancel()
        signal?.removeEventListener('abort', finish)
        resolve()
      }
      signal?.addEventListener('abort', finish, { once: true })
    })
  }

  // The promise belongs to this queue. Never modify a supplied promise.
  choose = <const V extends readonly [unknown, ...unknown[]]>(
    ...values: V
  ): Selection<V[number]> => {
    return (
      values.every(isEither)
        ? delegable(this.#pick(values))
        : this.#pick(values)
    ) as Selection<V[number]>
  }

  async #pick<T>(values: readonly T[]): Promise<T> {
    if (!values.length) throw new RangeError('Expected at least one choice')
    if (this.#drain !== undefined && this.#drain-- > 0) return values[0]!
    const index = await new Promise<number>((resolve) => {
      this.#choices.set(++this.#choiceId, { count: values.length, resolve })
    })
    return values[index]!
  }

  // Resolve dependency answers in request order. Gates control ordering.
  // Prune at the decision itself so search never runs a discarded branch.
  enabled(): string[] {
    for (const [id, choice] of this.#choices)
      return Array.from(
        { length: this.#remaining === 0 ? 1 : choice.count },
        (_, i) => `choice#${id}[${i}]`,
      )
    const names = [...this.#gates.keys()].sort()
    let next = Infinity
    for (const { at } of this.#timers.values()) next = Math.min(next, at)
    for (const [name, timer] of this.#timers)
      if (timer.at === next) names.push(name)
    return names
  }

  release(name: string, index: number): void {
    for (const [id, choice] of this.#choices) {
      this.#choices.delete(id)
      if (index) this.#remaining--
      choice.resolve(index)
      return
    }
    const timer = this.#timers.get(name)
    if (timer) {
      this.#timers.delete(name)
      this.now = timer.at
      timer.fire()
    } else {
      const release = this.#gates.get(name)!
      this.#gates.delete(name)
      release()
    }
  }

  stop(limit: number): void {
    this.#drain = limit
    for (const release of this.#gates.values()) release()
    for (const choice of this.#choices.values()) choice.resolve(0)
    for (const timer of this.#timers.values()) timer.fire()
    this.#gates.clear()
    this.#choices.clear()
    this.#timers.clear()
  }
}
