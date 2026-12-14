import { rejected, type Rejected } from './async.ts'
import { isCancellation } from './scope-cleanup.ts'
import { StreamCloseFailure } from './stream-close.ts'

/** Opens one named input on first demand. */
export type SelectSource = (signal: AbortSignal) => AsyncIterable<unknown>

type Values<T> = T[keyof T]

/** A union of tuples preserving the relationship between each key and its item. */
export type Selected<S> = Values<{
  [K in keyof S as K]-?: NonNullable<S[K]> extends (
    signal: AbortSignal,
  ) => AsyncIterable<infer T>
    ? readonly [K extends number ? `${K}` : K, T]
    : never
}>

const nextTurn = /* @__PURE__ */ Promise.resolve()

type Stop = (reason: unknown) => Promise<void>
type Owner = {
  start(stop: Stop): boolean
  finish(stop: Stop, errors?: Rejected[]): void
  fail(cause: unknown): void
}

type Reader = {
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
  sources: S,
  owner: Owner,
): AsyncIterableIterator<Selected<S>, void> & AsyncDisposable {
  const readers: Reader[] = []
  // A reader can be ready only once between pulls, so it is its own queue node.
  let head: Reader | undefined
  let tail: Reader | undefined
  let active = 0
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
      } else {
        reader.value = step.value
        if (tail) tail.nextReady = reader
        else head = reader
        tail = reader
      }
      wake?.()
    } catch (cause) {
      if (!isClosing()) owner.fail(cause)
      else {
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
      await Promise.all(
        readers.map(async (reader) => {
          if (reader.retired) return
          await reader.pending
          try {
            const closed = await reader.iterator?.return?.()
            if (closed?.value instanceof StreamCloseFailure) {
              ;(reader.errors ??= []).push(rejected(closed.value.error.cause))
            }
          } catch (cause) {
            ;(reader.errors ??= []).push(rejected(cause))
          }
        }),
      )
      let failures: Rejected[] | undefined
      for (const reader of readers) {
        if (reader.errors) (failures ??= []).push(...reader.errors)
      }
      owner.finish(stop, failures)
      readers.length = 0
    })
    for (const reader of readers) {
      if (!reader.retired) reader.controller.abort(reason)
    }
    head = tail = undefined
    wake?.()
    return closing
  }

  async function* read(): AsyncGenerator<Selected<S>, void> {
    if (closing || !owner.start(stop)) return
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
        const iterable = sources[key](reader.controller.signal)
        reader.iterator = iterable[Symbol.asyncIterator]()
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
        yield item
        if (!isClosing()) {
          reader.pending = pull(reader)
          // With one live reader there is no other input to wait for.
          if (active === 1) await reader.pending
        }
      }
    } catch (cause) {
      owner.fail(cause)
    } finally {
      if (!isClosing() && active === 0) {
        closing = nextTurn
        readers.length = 0
        owner.finish(stop)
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
