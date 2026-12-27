import {
  type Aborted,
  type Exit,
  type ExitError,
  type Rejected,
  type Suppressed,
  type Incident,
  type Incidents,
  type CleanupFailed,
  incident,
  toRejectedLeft,
} from './async.ts'
import {
  delegable,
  withObserver,
  type DelegablePromise,
} from './delegable-promise.ts'
import { type Either, type SerializedEither, left, right } from './either.ts'

const VENDOR = 'yeet'

/** A Standard Schema issue. */
type StandardSchemaIssue = {
  readonly message: string
  readonly path?:
    | ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>
    | undefined
}

/** A Standard Schema validation result. */
type StandardSchemaResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<StandardSchemaIssue> }

export type StandardSchemaV1<Input = unknown, Output = Input> = {
  readonly '~standard': {
    readonly version: 1
    readonly vendor: string
    /**
     * Run the vendor validator directly. A successful result contains the
     * transformed value. Use `parse` to get a Yeet outcome instead.
     *
     * @param value - Data to decode.
     * @param options - Optional vendor-specific `libraryOptions`.
     *
     * @example
     * ```ts
     * const schema = eitherSchema()
     * const result = await schema["~standard"].validate({ _tag: "Right", value: 1 })
     * ```
     */
    readonly validate: (
      value: unknown,
      options?: {
        readonly libraryOptions?: Record<string, unknown> | undefined
      },
    ) => StandardSchemaResult<Output> | Promise<StandardSchemaResult<Output>>
    readonly types?:
      | { readonly input: Input; readonly output: Output }
      | undefined
  }
}

/** The schema rejected the input. Issues retain the vendor's order and paths. */
export type InvalidInput = {
  readonly _tag: 'InvalidInput'
  readonly issues: readonly StandardSchemaIssue[]
}

/**
 * Run a Standard Schema against unknown input and return its transformed output.
 * Await the native promise to inspect the outcome, or delegate it with yield*.
 *
 * Invalid data yields `Left<InvalidInput>` with the original issues. A throw
 * or rejection from the validator yields `Left<Rejected>`. A decoded outcome
 * is itself data, so a valid error envelope becomes `Right(Left(error))`.
 *
 * @param schema - Standard Schema validator providing the output type.
 * @param input - Unknown data to decode.
 *
 * @example
 * ```ts
 * import { z } from "zod"
 * const count = await parse(z.coerce.number().int(), "42") // Right(42)
 * ```
 */
function parse<Output>(
  schema: StandardSchemaV1<unknown, Output>,
  input: unknown,
): DelegablePromise<Either<InvalidInput | Rejected, Output>> {
  return delegable(validate(schema, input))
}

// Only the compiler can prove the caller never receives the promise.
/**
 * Decode unknown input with a Standard Schema. Invalid data retains the original
 * issues. An unexpected validator failure becomes `Rejected`.
 *
 * @param schema - Validator supplying the inferred output type.
 * @param input - Data to decode.
 *
 * @example
 * ```ts
 * import { z } from "zod"
 * const result = await parse(z.string().trim(), "  Ada  ") // Right("Ada")
 * ```
 */
const parseWithObserver: typeof parse = /* @__PURE__ */ withObserver(
  parse,
  validate,
)
export { parseWithObserver as parse }

async function validate<Output>(
  schema: StandardSchemaV1<unknown, Output>,
  input: unknown,
): Promise<Either<InvalidInput | Rejected, Output>> {
  try {
    const pending = schema['~standard'].validate(input)
    // Keep a promise API without scheduling a second turn for a plain result.
    // Let await read a thenable's getter exactly once.
    const result = 'then' in pending ? await pending : pending
    const { issues } = result
    return issues === undefined
      ? right(result.value)
      : left({ _tag: 'InvalidInput', issues })
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}

export type StandardJSONSchemaV1<Input = unknown, Output = Input> = {
  readonly '~standard': {
    readonly version: 1
    readonly vendor: string
    readonly jsonSchema: {
      /**
       * Describe the accepted input as JSON Schema.
       *
       * @param options - Target dialect and optional vendor settings.
       *
       * @example
       * ```ts
       * const wire = serializedEitherSchema()
       * const schema = wire["~standard"].jsonSchema.input({ target: "draft-07" })
       * ```
       */
      readonly input: (options: StandardJSONSchemaOptions) => JsonSchema
      /**
       * Describe the validated output as JSON Schema.
       *
       * @param options - Target dialect and optional vendor settings.
       *
       * @example
       * ```ts
       * const wire = serializedEitherSchema()
       * const schema = wire["~standard"].jsonSchema.output({ target: "draft-07" })
       * ```
       */
      readonly output: (options: StandardJSONSchemaOptions) => JsonSchema
    }
    readonly types?:
      | { readonly input: Input; readonly output: Output }
      | undefined
  }
}

type StandardJSONSchemaOptions = {
  readonly target: 'draft-2020-12' | 'draft-07' | 'openapi-3.0' | ({} & string)
  readonly libraryOptions?: Record<string, unknown> | undefined
}

type JsonSchema = Record<string, unknown>

/** A Standard Schema that may also expose Standard JSON Schema conversion. */
type StandardSchemaWithOptionalJSONSchemaV1<Input = unknown, Output = Input> = {
  readonly '~standard': StandardSchemaV1<Input, Output>['~standard'] & {
    readonly jsonSchema?:
      | StandardJSONSchemaV1<Input, Output>['~standard']['jsonSchema']
      | undefined
  }
}

/** Options for {@link serializedEitherSchema} and {@link eitherSchema}. */
export type EitherSchemaOptions<E, A> = {
  readonly error?: StandardSchemaWithOptionalJSONSchemaV1<unknown, E>
  readonly value?: StandardSchemaWithOptionalJSONSchemaV1<unknown, A>
}

/** A Standard Schema for serialized `Either` JSON. */
export type SerializedEitherSchema<E, A> = StandardSchemaV1<
  unknown,
  SerializedEither<E, A>
> &
  StandardJSONSchemaV1<unknown, SerializedEither<E, A>>

/** A Standard Schema that validates serialized JSON and rehydrates an `Either`. */
export type EitherSchema<E, A> = StandardSchemaV1<unknown, Either<E, A>>

/** Options for {@link exitErrorSchema}. */
export type ExitErrorSchemaOptions<
  E,
  Reason = unknown,
  Cause = unknown,
  Release = never,
> = {
  readonly error?: StandardSchemaWithOptionalJSONSchemaV1<unknown, E>
  readonly reason?: StandardSchemaWithOptionalJSONSchemaV1<unknown, Reason>
  /** Validate incident causes in CleanupFailed and Suppressed. */
  readonly release?: StandardSchemaWithOptionalJSONSchemaV1<unknown, Release>
  readonly cause?: StandardSchemaWithOptionalJSONSchemaV1<unknown, Cause>
}

/** Options for {@link serializedExitSchema} and {@link exitSchema}. */
export type ExitSchemaOptions<
  E,
  A,
  Reason = unknown,
  Cause = unknown,
  Release = never,
> = ExitErrorSchemaOptions<E, Reason, Cause, Release> & {
  readonly value?: StandardSchemaWithOptionalJSONSchemaV1<unknown, A>
}

/** A Standard Schema for yeet's typed scoped error surface. */
export type ExitErrorSchema<
  E = never,
  Reason = unknown,
  Cause = unknown,
  Release = never,
> = StandardSchemaV1<unknown, ExitError<E, Reason, Cause, Release>> &
  StandardJSONSchemaV1<unknown, ExitError<E, Reason, Cause, Release>>

/** A Standard Schema for serialized `Exit` JSON. */
export type SerializedExitSchema<
  E,
  A,
  Reason = unknown,
  Cause = unknown,
  Release = never,
> = SerializedEitherSchema<ExitError<E, Reason, Cause, Release>, A>

/** A Standard Schema that validates serialized JSON and rehydrates an `Exit`. */
export type ExitSchema<
  E,
  A,
  Reason = unknown,
  Cause = unknown,
  Release = never,
> = StandardSchemaV1<unknown, Exit<E, A, Reason, Cause, Release>>

type InnerResult<T> =
  | { readonly value: T; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<StandardSchemaIssue> }

type SerializedCandidate = {
  readonly _tag?: unknown
  readonly reason?: unknown
  readonly cause?: unknown
  readonly error?: unknown
  readonly failures?: unknown
  readonly suppressed?: unknown
  readonly value?: unknown
}

/**
 * Validate a serialized outcome and keep the result as plain transport data.
 * Use this form when forwarding an envelope or generating JSON Schema.
 *
 * @param options - Optional `error` and `value` schemas for the nested payloads.
 *
 * @see {@link eitherSchema}
 *
 * @example
 * ```ts
 * import { z } from "zod"
 * const wire = serializedEitherSchema({ value: z.number() })
 * const result = await parse(wire, { _tag: "Right", value: 3 })
 * ```
 */
export function serializedEitherSchema<E = unknown, A = unknown>(
  options: EitherSchemaOptions<E, A> = {},
): SerializedEitherSchema<E, A> {
  return {
    '~standard': {
      version: 1,
      vendor: VENDOR,
      validate(
        value,
      ):
        | StandardSchemaResult<SerializedEither<E, A>>
        | Promise<StandardSchemaResult<SerializedEither<E, A>>> {
        return validateSerialized(value, options, false)
      },
      jsonSchema: {
        input: (jsonSchemaOptions) =>
          eitherJsonSchema(options, 'input', jsonSchemaOptions),
        output: (jsonSchemaOptions) =>
          eitherJsonSchema(options, 'output', jsonSchemaOptions),
      },
    },
  }
}

/**
 * Validate an envelope and restore a live outcome. A valid failure is
 * successful decoding, so the result can be `Right(Left(error))`.
 *
 * @param options - Optional `error` and `value` schemas for the nested payloads.
 *
 * @see {@link serializedEitherSchema}
 *
 * @example
 * ```ts
 * import { z } from "zod"
 * const schema = eitherSchema({ error: z.string() })
 * const result = await parse(schema, { _tag: "Left", error: "Busy" })
 * ```
 */
export function eitherSchema<E = unknown, A = unknown>(
  options: EitherSchemaOptions<E, A> = {},
): EitherSchema<E, A> {
  return {
    '~standard': {
      version: 1,
      vendor: VENDOR,
      validate(
        value,
      ):
        | StandardSchemaResult<Either<E, A>>
        | Promise<StandardSchemaResult<Either<E, A>>> {
        return validateSerialized(value, options, true)
      },
    },
  }
}

/**
 * Validate a scope failure on its own, including cancellation, rejection and
 * failures reported during cleanup.
 *
 * @param options - Optional schemas for domain errors, cancellation reasons, rejection causes and release failures.
 *
 * @example
 * ```ts
 * const result = await parse(exitErrorSchema(), aborted("closed"))
 * ```
 */
export function exitErrorSchema<
  E = never,
  Reason = unknown,
  Cause = unknown,
  Release = never,
>(
  options: ExitErrorSchemaOptions<E, Reason, Cause, Release> = {},
): ExitErrorSchema<E, Reason, Cause, Release> {
  return {
    '~standard': {
      version: 1,
      vendor: VENDOR,
      validate(
        value,
      ):
        | StandardSchemaResult<ExitError<E, Reason, Cause, Release>>
        | Promise<StandardSchemaResult<ExitError<E, Reason, Cause, Release>>> {
        return validateExitError(value, options)
      },
      jsonSchema: {
        input: (jsonSchemaOptions) =>
          exitErrorJsonSchema(options, 'input', jsonSchemaOptions),
        output: (jsonSchemaOptions) =>
          exitErrorJsonSchema(options, 'output', jsonSchemaOptions),
      },
    },
  }
}

/**
 * Validate a serialized scope exit while keeping the envelope as plain data.
 *
 * @param options - Schemas for the success value and individual scope error payloads.
 *
 * @see {@link exitSchema}
 *
 * @example
 * ```ts
 * const wire = serializedExitSchema()
 * const result = await parse(wire, { _tag: "Left", error: aborted("closed") })
 * ```
 */
export function serializedExitSchema<
  E = never,
  A = unknown,
  Reason = unknown,
  Cause = unknown,
  Release = never,
>(
  options: ExitSchemaOptions<E, A, Reason, Cause, Release> = {},
): SerializedExitSchema<E, A, Reason, Cause, Release> {
  const error = exitErrorSchema(options)
  return serializedEitherSchema(
    options.value === undefined ? { error } : { error, value: options.value },
  )
}

/**
 * Decode a serialized scope exit into a live outcome. Inspect the outer
 * result for malformed input and the inner result for the original exit.
 *
 * @param options - Schemas for the success value and individual scope error payloads.
 *
 * @see {@link serializedExitSchema}
 *
 * @example
 * ```ts
 * const result = await parse(exitSchema(), { _tag: "Right", value: 42 })
 * if (result._tag === "Right") console.log(result.value._tag) // Right
 * ```
 */
export function exitSchema<
  E = never,
  A = unknown,
  Reason = unknown,
  Cause = unknown,
  Release = never,
>(
  options: ExitSchemaOptions<E, A, Reason, Cause, Release> = {},
): ExitSchema<E, A, Reason, Cause, Release> {
  const error = exitErrorSchema(options)
  return eitherSchema(
    options.value === undefined ? { error } : { error, value: options.value },
  )
}

function validateSerialized<E, A>(
  value: unknown,
  options: EitherSchemaOptions<E, A>,
  hydrate: false,
):
  | StandardSchemaResult<SerializedEither<E, A>>
  | Promise<StandardSchemaResult<SerializedEither<E, A>>>

function validateSerialized<E, A>(
  value: unknown,
  options: EitherSchemaOptions<E, A>,
  hydrate: true,
):
  | StandardSchemaResult<Either<E, A>>
  | Promise<StandardSchemaResult<Either<E, A>>>

function validateSerialized<E, A>(
  value: unknown,
  options: EitherSchemaOptions<E, A>,
  hydrate: boolean,
):
  | StandardSchemaResult<Either<E, A>>
  | StandardSchemaResult<SerializedEither<E, A>>
  | Promise<StandardSchemaResult<Either<E, A>>>
  | Promise<StandardSchemaResult<SerializedEither<E, A>>> {
  if (!isSerializedCandidate(value)) {
    return failure('Expected serialized Either object')
  }

  if (value._tag === 'Left') {
    const unexpected = unexpectedProperty(value, 'error')
    if (unexpected !== undefined) {
      return failure('Unexpected serialized Either property', [unexpected])
    }

    const result = validateInner(options.error, value, 'error')
    if (hydrate) {
      if (isPromiseLike(result)) return result.then(finishLeftHydrated<E, A>)
      return finishLeftHydrated<E, A>(result)
    }

    if (isPromiseLike(result)) return result.then(finishLeftSerialized<E, A>)
    return finishLeftSerialized<E, A>(result)
  }

  if (value._tag === 'Right') {
    const unexpected = unexpectedProperty(value, 'value')
    if (unexpected !== undefined) {
      return failure('Unexpected serialized Either property', [unexpected])
    }

    const result = validateInner(options.value, value, 'value')
    if (hydrate) {
      if (isPromiseLike(result)) return result.then(finishRightHydrated<E, A>)
      return finishRightHydrated<E, A>(result)
    }

    if (isPromiseLike(result)) return result.then(finishRightSerialized<E, A>)
    return finishRightSerialized<E, A>(result)
  }

  return failure('Expected _tag to be "Left" or "Right"', ['_tag'])
}

function validateExitError<E, Reason, Cause, Release>(
  value: unknown,
  options: ExitErrorSchemaOptions<E, Reason, Cause, Release>,
):
  | StandardSchemaResult<ExitError<E, Reason, Cause, Release>>
  | Promise<StandardSchemaResult<ExitError<E, Reason, Cause, Release>>> {
  if (
    isSerializedCandidate(value) &&
    (value._tag === 'CleanupFailed' || value._tag === 'Suppressed')
  ) {
    const combined = value._tag === 'Suppressed'
    const key = combined ? 'suppressed' : 'failures'
    const unexpected = unexpectedProperty(
      value,
      key,
      combined ? 'error' : undefined,
    )
    if (unexpected !== undefined)
      return failure('Unexpected Exit error property', [unexpected])
    const list = value[key]
    if (!Object.hasOwn(value, key) || !Array.isArray(list) || !list.length)
      return failure('Expected one or more cleanup incidents', [key])
    if (!combined) {
      const checked = validateCleanupList(list, options)
      return isPromiseLike(checked)
        ? checked.then(finishCleanup<Release | Rejected<Cause>>)
        : finishCleanup(checked)
    }
    const error = Object.hasOwn(value, 'error') ? value.error : undefined
    if (
      isSerializedCandidate(error) &&
      (error._tag === 'Suppressed' || error._tag === 'CleanupFailed')
    )
      return failure('Expected a primary error', ['error'])
    const primary = validatePrimary(error, options)
    const suppressed = validateCleanupList(list, options)
    if (isPromiseLike(primary) || isPromiseLike(suppressed)) {
      return Promise.all([primary, suppressed]).then(([error, suppressed]) =>
        finishSuppressed(error, suppressed),
      )
    }
    return finishSuppressed(primary, suppressed)
  }
  return validatePrimary(value, options)
}

function validatePrimary<E, Reason, Cause>(
  value: unknown,
  options: ExitErrorSchemaOptions<E, Reason, Cause, unknown>,
):
  | InnerResult<E | Aborted<Reason> | Rejected<Cause>>
  | Promise<InnerResult<E | Aborted<Reason> | Rejected<Cause>>> {
  if (isSerializedCandidate(value) && value._tag === 'Aborted') {
    const unexpected = unexpectedProperty(value, 'reason')
    if (unexpected !== undefined) {
      return failure('Unexpected Exit error property', [unexpected])
    }

    const result = validateInner(options.reason, value, 'reason')
    if (isPromiseLike(result)) return result.then(finishAborted<Reason>)
    return finishAborted(result)
  }

  if (isSerializedCandidate(value) && value._tag === 'Rejected') {
    return validateRejected(value, options)
  }

  return options.error
    ? options.error['~standard'].validate(value)
    : failure('Expected Exit error')
}

function finishCleanup<C>(
  result: InnerResult<Incidents<C>>,
): InnerResult<CleanupFailed<C>> {
  if (result.issues) return prefixIssues(result, 'failures')
  return { value: { _tag: 'CleanupFailed', failures: result.value } }
}

function validateRejected<Cause>(
  value: SerializedCandidate,
  options: ExitErrorSchemaOptions<unknown, unknown, Cause, unknown>,
):
  | StandardSchemaResult<Rejected<Cause>>
  | Promise<StandardSchemaResult<Rejected<Cause>>> {
  const unexpected = unexpectedProperty(value, 'cause')
  if (unexpected !== undefined) {
    return failure('Unexpected Exit error property', [unexpected])
  }

  const result = validateInner(options.cause, value, 'cause')
  if (isPromiseLike(result)) return result.then(finishRejected<Cause>)
  return finishRejected(result)
}

function validateCleanupList<E, Cause>(
  values: readonly unknown[],
  options: ExitErrorSchemaOptions<unknown, unknown, Cause, E>,
):
  | InnerResult<Incidents<E | Rejected<Cause>>>
  | Promise<InnerResult<Incidents<E | Rejected<Cause>>>> {
  type Entry = InnerResult<E | Rejected<Cause>>
  const results: (Entry | Promise<Entry>)[] = []
  try {
    for (let index = 0; index < values.length; index++) {
      const entry: unknown = values[index]
      if (
        typeof entry !== 'object' ||
        !entry ||
        Array.isArray(entry) ||
        Object.keys(entry).some((k) => k !== 'cause')
      ) {
        results.push(failure('Expected a cleanup incident', [index]))
        continue
      }
      const value = Object.hasOwn(entry, 'cause')
        ? (entry as { cause: unknown }).cause
        : undefined
      const result: Entry | Promise<Entry> =
        isSerializedCandidate(value) && value._tag === 'Rejected'
          ? validateRejected(value, options)
          : options.release
            ? options.release['~standard'].validate(value)
            : failure('Expected Rejected', [])
      results.push(
        isPromiseLike(result)
          ? result.then((inner) =>
              prefixIssues(prefixIssues(inner, 'cause'), index),
            )
          : prefixIssues(prefixIssues(result, 'cause'), index),
      )
    }
  } catch (cause) {
    // A later validator can throw while earlier checks are still pending.
    // Keep every started promise observed, including the primary error check.
    results.push(Promise.reject(cause))
  }

  if (results.some(isPromiseLike)) {
    // Promise.all already assimilates the synchronous entries in this mixed list.
    // oxlint-disable-next-line typescript/await-thenable
    return Promise.all(results).then(finishCleanupList)
  }
  return finishCleanupList(results as Entry[])
}

function validateInner<T>(
  schema: StandardSchemaWithOptionalJSONSchemaV1<unknown, T> | undefined,
  envelope: SerializedCandidate,
  path: 'value' | 'error' | 'reason' | 'cause',
): InnerResult<T> | Promise<InnerResult<T>> {
  const value = Object.hasOwn(envelope, path) ? envelope[path] : undefined
  if (schema === undefined) return { value: value as T }

  const result = schema['~standard'].validate(value)
  if (isPromiseLike(result)) {
    return result.then((inner) => prefixIssues(inner, path))
  }
  return prefixIssues(result, path)
}

function prefixIssues<T>(
  result: StandardSchemaResult<T>,
  path: PropertyKey,
): InnerResult<T> {
  if (result.issues !== undefined) {
    return {
      issues: result.issues.map((issue) => ({
        ...issue,
        path: [path, ...(issue.path ?? [])],
      })),
    }
  }
  return result
}

function finishAborted<Reason>(
  result: InnerResult<Reason>,
): StandardSchemaResult<Aborted<Reason>> {
  if (result.issues !== undefined) return result

  return { value: { _tag: 'Aborted', reason: result.value } }
}

function finishRejected<Cause>(
  result: InnerResult<Cause>,
): StandardSchemaResult<Rejected<Cause>> {
  if (result.issues !== undefined) return result

  return { value: { _tag: 'Rejected', cause: result.value } }
}

function finishCleanupList<T>(
  results: readonly InnerResult<T>[],
): InnerResult<Incidents<T>> {
  let values: [Incident<T>, ...Incident<T>[]] | undefined
  let issues: StandardSchemaIssue[] | undefined
  for (const result of results) {
    if (result.issues !== undefined) {
      issues ??= []
      for (const issue of result.issues) issues.push(issue)
    } else if (!issues) {
      if (values) values.push(incident(result.value))
      else values = [incident(result.value)]
    }
  }
  if (issues) return { issues }
  return values ? { value: values } : failure('Expected at least one incident')
}

function finishSuppressed<E, Reason, Cause, Release>(
  error: StandardSchemaResult<E | Aborted<Reason> | Rejected<Cause>>,
  suppressed: InnerResult<Incidents<Release | Rejected<Cause>>>,
): StandardSchemaResult<
  Suppressed<E | Aborted<Reason> | Rejected<Cause>, Release | Rejected<Cause>>
> {
  if (error.issues !== undefined || suppressed.issues !== undefined) {
    return {
      issues: [
        ...(error.issues?.map((issue) => ({
          ...issue,
          path: ['error', ...(issue.path ?? [])],
        })) ?? []),
        ...(suppressed.issues?.map((issue) => ({
          ...issue,
          path: ['suppressed', ...(issue.path ?? [])],
        })) ?? []),
      ],
    }
  }

  return {
    value: {
      _tag: 'Suppressed',
      error: error.value,
      suppressed: suppressed.value,
    },
  }
}

function finishLeftSerialized<E, A>(
  result: InnerResult<E>,
): StandardSchemaResult<SerializedEither<E, A>> {
  if (result.issues !== undefined) return result

  const serialized = { _tag: 'Left' as const, error: result.value }
  return { value: serialized }
}

function finishLeftHydrated<E, A>(
  result: InnerResult<E>,
): StandardSchemaResult<Either<E, A>> {
  if (result.issues !== undefined) return result

  return { value: left(result.value) }
}

function finishRightSerialized<E, A>(
  result: InnerResult<A>,
): StandardSchemaResult<SerializedEither<E, A>> {
  if (result.issues !== undefined) return result

  const serialized = { _tag: 'Right' as const, value: result.value }
  return { value: serialized }
}

function finishRightHydrated<E, A>(
  result: InnerResult<A>,
): StandardSchemaResult<Either<E, A>> {
  if (result.issues !== undefined) return result

  return { value: right(result.value) }
}

function failure(
  message: string,
  path?: ReadonlyArray<PropertyKey>,
): { readonly issues: ReadonlyArray<StandardSchemaIssue> } {
  return {
    issues: [path === undefined ? { message } : { message, path }],
  }
}

function unexpectedProperty(
  value: SerializedCandidate,
  payload: string,
  second?: string,
): string | undefined {
  for (const key of Object.keys(value)) {
    if (key !== '_tag' && key !== payload && key !== second) return key
  }
  return undefined
}

function eitherJsonSchema<E, A>(
  options: EitherSchemaOptions<E, A>,
  direction: 'input' | 'output',
  jsonSchemaOptions: StandardJSONSchemaOptions,
): JsonSchema {
  return {
    oneOf: [
      {
        type: 'object',
        properties: {
          _tag: { enum: ['Left'] },
          error: jsonSchemaFor(options.error, direction, jsonSchemaOptions),
        },
        required: options.error === undefined ? ['_tag'] : ['_tag', 'error'],
        additionalProperties: false,
      },
      {
        type: 'object',
        properties: {
          _tag: { enum: ['Right'] },
          value: jsonSchemaFor(options.value, direction, jsonSchemaOptions),
        },
        required: options.value === undefined ? ['_tag'] : ['_tag', 'value'],
        additionalProperties: false,
      },
    ],
  }
}

function exitErrorJsonSchema<E, Reason, Cause, Release>(
  options: ExitErrorSchemaOptions<E, Reason, Cause, Release>,
  direction: 'input' | 'output',
  jsonSchemaOptions: StandardJSONSchemaOptions,
): JsonSchema {
  const domain = options.error
    ? jsonSchemaFor(options.error, direction, jsonSchemaOptions)
    : undefined
  const release = Object.is(options.release, options.error)
    ? domain
    : options.release
      ? jsonSchemaFor(options.release, direction, jsonSchemaOptions)
      : undefined
  const defect: JsonSchema = {
    type: 'object',
    properties: {
      _tag: { enum: ['Rejected'] },
      cause: jsonSchemaFor(options.cause, direction, jsonSchemaOptions),
    },
    required: options.cause === undefined ? ['_tag'] : ['_tag', 'cause'],
    additionalProperties: false,
  }
  const aborted: JsonSchema = {
    type: 'object',
    properties: {
      _tag: { enum: ['Aborted'] },
      reason: jsonSchemaFor(options.reason, direction, jsonSchemaOptions),
    },
    required: options.reason === undefined ? ['_tag'] : ['_tag', 'reason'],
    additionalProperties: false,
  }
  const cleanup = {
    type: 'array',
    minItems: 1,
    items: {
      type: 'object',
      properties: { cause: release ? { anyOf: [defect, release] } : defect },
      required: ['cause'],
      additionalProperties: false,
    },
  }
  function combined(error: JsonSchema): JsonSchema {
    return {
      type: 'object',
      properties: {
        _tag: { enum: ['Suppressed'] },
        error,
        suppressed: cleanup,
      },
      required: ['_tag', 'error', 'suppressed'],
      additionalProperties: false,
    }
  }

  const primary: JsonSchema[] = [aborted, defect]
  if (domain) primary.push(domain)
  const variants = [
    ...primary,
    combined({ anyOf: primary }),
    {
      type: 'object',
      properties: { _tag: { enum: ['CleanupFailed'] }, failures: cleanup },
      required: ['_tag', 'failures'],
      additionalProperties: false,
    },
  ]

  return { anyOf: variants }
}

function jsonSchemaFor(
  schema: StandardSchemaWithOptionalJSONSchemaV1 | undefined,
  direction: 'input' | 'output',
  options: StandardJSONSchemaOptions,
): JsonSchema {
  const jsonSchema = schema?.['~standard'].jsonSchema
  if (jsonSchema === undefined) return {}

  return jsonSchema[direction](options)
}

function isSerializedCandidate(value: unknown): value is SerializedCandidate {
  return (
    typeof value === 'object' && value !== null && Object.hasOwn(value, '_tag')
  )
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function'
  )
}
