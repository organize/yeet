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
  id: number | string
  next?: Choice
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
  #timers?: Map<string, Timer>
  #counts?: Map<string, number>
  #gates?: Map<string, () => void>
  #head: Choice | undefined
  #tail: Choice | undefined
  #pendingNamed?: NamedChoice[]
  #reads?: Map<string, number>
  #choiceId = 0
  #remaining: number
  #drain: number | undefined

  constructor(maxFaults: number = Infinity) {
    this.#remaining = maxFaults
  }

  #name(label: string) {
    const counts = (this.#counts ??= new Map())
    const n = (counts.get(label) ?? 0) + 1
    counts.set(label, n)
    return `${label}#${n}`
  }

  gate: Controls['gate'] = (label) => {
    if (this.#drain !== undefined && this.#drain-- > 0) return Promise.resolve()
    return new Promise<void>((resolve) =>
      (this.#gates ??= new Map()).set(this.#name(label), resolve),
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
    const timers = (this.#timers ??= new Map())
    timers.set(key, { at, fire })
    return () => {
      timers.delete(key)
    }
  }

  sleep: Controls['sleep'] = (ms, signal) => {
    if (signal?.aborted) return Promise.resolve()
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

  #pick<T>(values: readonly T[], named?: ReadSite): Promise<T> {
    const count = values.length
    if (!count)
      return Promise.reject(new RangeError('Expected at least one choice'))
    return new Promise<T>((settle) => {
      if (this.#drain !== undefined && this.#drain-- > 0) {
        settle(values[0]!)
        return
      }
      const resolve = (index: number) => settle(values[index]!)
      if (named)
        (this.#pendingNamed ??= []).push({
          site: named.site,
          keys: named.keys,
          id: 0,
          count,
          resolve,
        })
      else this.#append({ id: ++this.#choiceId, count, resolve })
    })
  }

  // Choices only ever leave in arrival order. Keep the queue on the
  // existing requests so releasing one needs no lookup or iterator.
  #append(choice: Choice) {
    if (this.#tail) this.#tail.next = choice
    else this.#head = choice
    this.#tail = choice
  }

  // Sort just the new reads. A later request cannot overtake one already
  // queued. Stable sorting preserves request order within a single site.
  #enqueueNamed(pending: NamedChoice[]) {
    if (pending.length > 1)
      pending.sort((a, b) => (a.site < b.site ? -1 : a.site > b.site ? 1 : 0))
    const reads = (this.#reads ??= new Map<string, number>())
    for (const choice of pending) {
      const n = (reads.get(choice.site) ?? 0) + 1
      reads.set(choice.site, n)
      choice.id = `choice@${JSON.stringify(choice.site)}#${n}`
      this.#append(choice)
    }
    pending.length = 0
  }

  // Positional reads retain request order. Gates control timing.
  enabled(): string[] {
    if (this.#pendingNamed?.length) this.#enqueueNamed(this.#pendingNamed)
    const choice = this.#head
    if (choice) {
      const { id } = choice
      if (choice.keys) {
        // At the fault bound only the default can run. Keep the menu in
        // the decision so a changed alternative still invalidates replay.
        if (this.#remaining === 0 && choice.keys.length > 1)
          return [
            `${id}[${JSON.stringify(choice.keys[0])}] alternatives=${JSON.stringify(choice.keys.slice(1))}`,
          ]
        return choice.keys.map((key) => `${id}[${JSON.stringify(key)}]`)
      }
      const count = this.#remaining === 0 ? 1 : choice.count
      const names: string[] = []
      for (let i = 0; i < count; i++) names.push(`choice#${id}[${i}]`)
      return names
    }
    const names = this.#gates ? [...this.#gates.keys()].sort() : []
    if (!this.#timers?.size) return names
    let next = Infinity
    for (const { at } of this.#timers.values()) next = Math.min(next, at)
    for (const [name, timer] of this.#timers)
      if (timer.at === next) names.push(name)
    return names
  }

  release(name: string, index: number): void {
    const choice = this.#head
    if (choice) {
      this.#head = choice.next
      if (!this.#head) this.#tail = undefined
      if (index) this.#remaining--
      choice.resolve(index)
      return
    }
    const timer = this.#timers?.get(name)
    if (timer) {
      this.#timers!.delete(name)
      this.now = timer.at
      timer.fire()
    } else {
      const gates = this.#gates!
      const release = gates.get(name)!
      gates.delete(name)
      release()
    }
  }

  stop(limit: number): void {
    this.#drain = limit
    if (this.#gates) {
      for (const release of this.#gates.values()) release()
      this.#gates.clear()
    }
    for (let choice = this.#head; choice; choice = choice.next)
      choice.resolve(0)
    this.#head = this.#tail = undefined
    if (this.#pendingNamed) {
      for (const choice of this.#pendingNamed) choice.resolve(0)
      this.#pendingNamed.length = 0
    }
    if (this.#timers) {
      for (const timer of this.#timers.values()) timer.fire()
      this.#timers.clear()
    }
  }
}
