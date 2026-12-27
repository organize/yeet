export { acquire } from './scope-resource.ts'
export { spawn } from './request.ts'
import { first } from './resource-first.ts'
import { resource as describe } from './resource.ts'

/**
 * Describe a resource once and open it inside a scope. Compose dependencies
 * with a generator, open independent resources together with a record, or
 * use `resource.first` to keep the first successful candidate.
 *
 * @example
 * ```ts
 * const lease = resource(() => new DisposableStack())
 * const result = await scoped(async function* () {
 *   const stack = yield* lease
 *   return stack.disposed
 * })
 * ```
 */
export const resource: typeof describe & {
  readonly first: typeof first
} = /* @__PURE__ */ Object.assign(describe, { first })

export type { DelegablePromise } from './delegable-promise.ts'
export { match } from './match.ts'
export type { Resource, ResourceStep } from './resource.ts'
export { recover } from './recover.ts'
export { attempt } from './attempt.ts'
export type { Selected, SelectSource } from './select.ts'
export type { Either, InferE, InferA } from './either.ts'
export { type Left, type Right, left, right, isEither } from './either.ts'

export type {
  Aborted,
  AllFailed,
  CleanupFailed,
  Incident,
  Incidents,
  Exit,
  ExitError,
  ForkEachCompletion,
  ForkEachIterator,
  ForkEachOptions,
  ForkEachStopped,
  ForkEachTask,
  Rejected,
  ScopeSignal,
  ScopeTask,
  SiblingSettled,
  SpawnedTask,
  Suppressed,
} from './async.ts'
export {
  aborted,
  cleanupFailed,
  forkEachStopped,
  rejected,
  capture,
  siblingSettled,
  suppressed,
} from './async.ts'

export type { Collected, Check, ChecksFailed, AllInput } from './combinators.ts'
export {
  either,
  scoped,
  deadline,
  retry,
  type Timeout,
  validate,
  firstOf,
  collect,
  all,
  ensure,
} from './combinators.ts'

// Declaration emit needs public names for inferred results, requests and
// generator yields. Keep the unique symbols behind these aliases private.
export type {
  Forked,
  OwnedStep,
  TaskHandle,
  ScopedExit,
  ScopedError,
  PrimaryError,
  CleanupCause,
} from './async.ts'
export type { Delegation, Owned } from './iteration.ts'
