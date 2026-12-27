import type { Controls } from './schedule.ts'

import { type Clock, milliseconds } from './clock.ts'
import { delegable, type DelegablePromise } from './delegable-promise.ts'
import { isEither, type Either } from './either.ts'

// Test the whole union. A mixed choice has no safe delegation protocol.
export type Selection<T> = [T] extends [Either<unknown, unknown>]
  ? DelegablePromise<T>
  : Promise<Awaited<T>>

export type Answers<A> = A &
  (keyof A extends never ? never : keyof A extends string ? unknown : never)

type Timer = { at: number; fire: () => void }
type Choice = {
  count: number
  resolve: (index: number) => void
  keys?: readonly string[]
}
type ReadSite = { site: string; keys: readonly string[] }
type NamedChoice = Choice & ReadSite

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
  #choices = new Map<number | string, Choice>()
  #pendingNamed?: NamedChoice[]
  #reads?: Map<string, number>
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

  choose: Controls['choose'] = Object.assign(
    <const V extends readonly [unknown, ...unknown[]]>(...values: V) =>
      this.#select(values),
    {
      at: <const A extends object>(site: string, answers: Answers<A>) => {
        // Keep the default first, then make the rest independent of insertion order.
        const keys = Object.keys(answers)
        const ordered =
          keys.length > 2 ? [keys[0]!, ...keys.slice(1).sort()] : keys
        return this.#select(
          ordered.map((key) => answers[key as keyof A]),
          { site, keys: ordered },
        )
      },
    },
  )

  // The promise belongs to this queue. Never modify a supplied promise.
  #select<V extends readonly unknown[]>(
    values: V,
    named?: ReadSite,
  ): Selection<V[number]> {
    return (
      values.every(isEither)
        ? delegable(this.#pick(values, named))
        : this.#pick(values, named)
    ) as Selection<V[number]>
  }

  async #pick<T>(values: readonly T[], named?: ReadSite): Promise<T> {
    if (!values.length) throw new RangeError('Expected at least one choice')
    if (this.#drain !== undefined && this.#drain-- > 0) return values[0]!
    const index = await new Promise<number>((resolve) => {
      const count = values.length
      if (named) (this.#pendingNamed ??= []).push({ ...named, count, resolve })
      else this.#choices.set(++this.#choiceId, { count, resolve })
    })
    return values[index]!
  }

  // Sort just the new reads. A later request cannot overtake one already
  // queued. Stable sorting preserves request order within a single site.
  #enqueueNamed(pending: NamedChoice[]) {
    pending.sort((a, b) => (a.site < b.site ? -1 : a.site > b.site ? 1 : 0))
    const reads = (this.#reads ??= new Map<string, number>())
    for (const choice of pending) {
      const n = (reads.get(choice.site) ?? 0) + 1
      reads.set(choice.site, n)
      this.#choices.set(`choice@${JSON.stringify(choice.site)}#${n}`, choice)
    }
    pending.length = 0
  }

  // Positional reads retain request order. Gates control timing.
  enabled(): string[] {
    if (this.#pendingNamed?.length) this.#enqueueNamed(this.#pendingNamed)
    for (const [id, choice] of this.#choices) {
      if (choice.keys) {
        // At the fault bound only the default can run. Keep the menu in
        // the decision so a changed alternative still invalidates replay.
        if (this.#remaining === 0 && choice.keys.length > 1)
          return [
            `${id}[${JSON.stringify(choice.keys[0])}] alternatives=${JSON.stringify(choice.keys.slice(1))}`,
          ]
        return choice.keys.map((key) => `${id}[${JSON.stringify(key)}]`)
      }
      return Array.from(
        { length: this.#remaining === 0 ? 1 : choice.count },
        (_, i) => `choice#${id}[${i}]`,
      )
    }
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
    if (this.#pendingNamed) {
      for (const choice of this.#pendingNamed) choice.resolve(0)
      this.#pendingNamed.length = 0
    }
    for (const timer of this.#timers.values()) timer.fire()
    this.#gates.clear()
    this.#choices.clear()
    this.#timers.clear()
  }
}
