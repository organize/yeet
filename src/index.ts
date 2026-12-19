import { first } from './resource-first.ts'
import { resource as describe } from './resource.ts'

export const resource: typeof describe & { readonly first: typeof first } =
  /* @__PURE__ */ Object.assign(describe, { first })

export type { OutcomePromise } from './outcome-promise.ts'
export { match } from './match.ts'
export type { Resource } from './resource.ts'
export { recover } from './recover.ts'
export { attempt } from './attempt.ts'
export type { Selected, SelectSource } from './select.ts'
export type { Either, InferE, InferA } from './either.ts'
export {
  Left,
  Right,
  left,
  right,
  isEither,
  isLeft,
  isRight,
  outcomeTag,
  fromJSON,
  isSerializedEither,
} from './either.ts'

export type {
  Aborted,
  AllFailed,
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
