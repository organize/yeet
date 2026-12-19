import type { AsyncSequence } from './iteration.ts'
import type { NamedMember } from './named-inputs.ts'
import type { Scope } from './scope.ts'
import type { TraceNode } from './trace-context.ts'

import { rejected, type Rejected, toRejectedLeft } from './async.ts'
import { isCancellation } from './scope-cleanup.ts'
import { drainSource, StreamCloseFailure } from './stream-close.ts'

/** Opens one named input on first demand. */
export type SelectSource = (signal: AbortSignal) => AsyncSequence<unknown>

type Selection<K, V> = V extends (signal: AbortSignal) => AsyncIterable<infer T>
  ? readonly [K extends number ? `${K}` : K, T]
  : never

/** A union of tuples preserving the relationship between each key and its item. */
export type Selected<S> = NamedMember<{
  [K in keyof S as K]-?: Selection<K, S[K]>
}>

const nextTurn = /* @__PURE__ */ Promise.resolve()

type Reader = {
  trace?: TraceNode
  failed?: boolean
  key: PropertyKey
  controller: AbortController
  iterator?: AsyncIterator<unknown> | undefined
  pending?: Promise<void>
  retired?: boolean
  value?: unknown
  nextReady?: Reader | undefined
  errors?: Rejected[]
}

export function selectSources<S extends { [K in keyof S]: SelectSource }>(
  owner: Scope,
  sources: S,
): AsyncIterableIterator<Selected<S>, void> & AsyncDisposable {
  const readers: Reader[] = []
  // A reader can be ready only once between pulls, so it is its own queue node.
  let head: Reader | undefined
  let tail: Reader | undefined
  let active = 0
  let selection: TraceNode | undefined
  let consuming: Reader | undefined
  let failed = false
  let wake: (() => void) | undefined
  const wait = (resolve: () => void): void => {
    wake = resolve
  }
  let closing: Promise<void> | undefined
  const isClosing = (): boolean => closing !== undefined

  async function pull(reader: Reader): Promise<void> {
    // Install pending before invoking user code. The microtask also gives
    // other inputs a chance to publish completions before this refill.
    await nextTurn
    if (isClosing()) return
    try {
      const step = await reader.iterator!.next()
      if (isClosing()) return
      if (step.done) {
        reader.retired = true
        reader.iterator = undefined
        active--
        reader.trace?.end()
      } else {
        reader.value = step.value
        if (tail) tail.nextReady = reader
        else head = reader
        tail = reader
      }
      wake?.()
    } catch (cause) {
      if (!isClosing()) {
        reader.failed = true
        owner.fail(toRejectedLeft(cause))
      } else {
        const reason: unknown = reader.controller.signal.reason
        if (!isCancellation(cause, reason))
          (reader.errors ??= []).push(rejected(cause))
      }
    }
  }

  // oxlint-disable-next-line typescript/promise-function-async
  function stop(reason?: unknown): Promise<void> {
    if (closing) return closing
    if (reason === undefined)
      reason = new DOMException('Selection closed', 'AbortError')
    closing = nextTurn.then(async () => {
      await Promise.all(readers.map(closeReader))
      let failures: Rejected[] | undefined
      for (const reader of readers) {
        if (reader.errors) (failures ??= []).push(...reader.errors)
        if (reader.failed || reader.errors) {
          failed = true
          reader.trace?.reject()
        } else if (!reader.retired) reader.trace?.end()
      }
      if (failed) selection?.reject()
      else selection?.end()
      owner.untrackReader(stop, failures)
      readers.length = 0
    })
    selection?.close()
    for (const reader of readers) {
      if (!reader.retired) {
        reader.trace?.close()
        reader.controller.abort(reason)
      }
    }
    consuming = head = tail = undefined
    wake?.()
    return closing
  }

  async function* read(): AsyncGenerator<Selected<S>, void> {
    if (closing || !owner.trackReader(stop)) return
    selection = owner.trace?.child('select')
    let opening: Reader | undefined
    try {
      for (const key of Reflect.ownKeys(sources) as (keyof S)[]) {
        if (isClosing()) break
        if (!Object.prototype.propertyIsEnumerable.call(sources, key)) continue
        const reader: Reader = {
          key,
          controller: new AbortController(),
          nextReady: undefined,
          value: undefined,
        }
        readers.push(reader)
        opening = reader
        if (selection) {
          reader.trace = selection.source(key, () =>
            reader === consuming
              ? 'consuming'
              : reader === tail || reader.nextReady
                ? 'ready'
                : 'waiting',
          )
          reader.trace.bind(reader.controller.signal)
        }
        const iterable = sources[key](reader.controller.signal)
        reader.iterator = iterable[Symbol.asyncIterator]()
        opening = undefined
        active++
        reader.pending = pull(reader)
      }
      while (!isClosing() && active > 0) {
        const reader = head
        if (!reader) {
          await new Promise<void>(wait)
          wake = undefined
          continue
        }
        head = reader.nextReady
        reader.nextReady = undefined
        if (!head) tail = undefined
        // Each reader stores only values pulled from its own key.
        const item = [reader.key, reader.value] as unknown as Selected<S>
        reader.value = undefined
        consuming = reader
        yield item
        consuming = undefined
        if (!isClosing()) {
          reader.pending = pull(reader)
          // With one live reader there is no other input to wait for.
          if (active === 1) await reader.pending
        }
      }
    } catch (cause) {
      failed = true
      if (opening) opening.failed = true
      owner.fail(toRejectedLeft(cause))
    } finally {
      if (!isClosing() && active === 0) {
        closing = nextTurn
        readers.length = 0
        selection?.end()
        owner.untrackReader(stop)
      } else await stop()
    }
  }

  const gen = read()
  return {
    [Symbol.asyncIterator]() {
      return this
    },
    next: gen.next.bind(gen),
    async return() {
      await stop()
      return await gen.return()
    },
    async [Symbol.asyncDispose]() {
      await this.return!()
    },
  }
}

async function closeReader(reader: Reader): Promise<void> {
  if (reader.retired) return
  await reader.pending
  try {
    let closed = await reader.iterator?.return?.()
    if (closed && !closed.done) closed = await drainSource(reader.iterator!)
    if (closed?.value instanceof StreamCloseFailure) {
      ;(reader.errors ??= []).push(rejected(closed.value.error.cause))
    }
  } catch (cause) {
    ;(reader.errors ??= []).push(rejected(cause))
  }
}
