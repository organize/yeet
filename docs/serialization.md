[Guide](README.md) · [API reference](reference.md)

# Serialization and schemas

`Left` and `Right` serialize to small tagged JSON objects. The same envelope can carry a posted amount or the reason a claim was refused.

Choose the decoder by how much you trust the sender.

| What arrived?                                      | Use                                                                          |
| -------------------------------------------------- | ---------------------------------------------------------------------------- |
| A trusted envelope your application wrote          | [`fromJSON`](#hydrating-trusted-json)                                        |
| A response from another service                    | [`parse` with `eitherSchema`](#validating-untrusted-json)                    |
| A scoped job's result, including teardown failures | [`exitSchema`](#scoped-results)                                              |
| A plain payload without an outcome envelope        | [`parse` with your own schema](composition.md#parse-with-an-existing-schema) |

## Send a result

```ts
import { left, right } from '@big-time/yeet/result'

JSON.stringify(left('Nope'))
// {"_tag":"Left","error":"Nope"}
// inferred: string

JSON.stringify(right({ id: 'user-1' }))
// {"_tag":"Right","value":{"id":"user-1"}}
// inferred: string
```

`toJSON()` eagerly converts nested values that provide their own `toJSON`.
Native `Error` objects become plain `{ name, message, ...fields }` objects. This
keeps the returned transport object boring even in frameworks that inspect
prototypes before JSON encoding. If a custom serializer can throw, wrap the
call in `capture(() => JSON.stringify(result))`.

```ts
class NotFound extends Error {
  readonly _tag = 'NotFound'

  toJSON() {
    return { _tag: this._tag, message: this.message }
  }
}

left(new NotFound('User not found')).toJSON()
// { _tag: 'Left', error: { _tag: 'NotFound', message: 'User not found' } }
// inferred: SerializedLeft<{ _tag: "NotFound"; message: string }>
```

### Sending a void result

A successful write often returns `void`. JSON drops object properties whose
value is `undefined`, so `JSON.stringify(right(undefined))` produces
`{"_tag":"Right"}`. Decoding restores `right(undefined)`. An explicit
`null` stays `null`. The same convention applies to `Left.error`,
`Aborted.reason` and `Rejected.cause`, including nested cleanup failures.

A payload schema receives `undefined` for an omitted field. It can accept
that value, provide a default or reject it at the field's path. For example,
`exitSchema({ value: z.void() })` accepts a tag-only success and
`exitSchema({ value: z.number() })` rejects it. A domain failure in an exit
still needs an `error` or `release` schema. The `suppressed` array remains required.

Generated JSON Schema allows omitted unconstrained payloads. It conservatively
requires fields with a supplied validator because Standard Schema doesn't
declare whether a validator accepts `undefined`.

## Hydrating trusted JSON

For trusted values that already have the serialized shape, `fromJSON` hydrates
them back into `Left` / `Right` instances:

```ts
import {
  fromJSON,
  isSerializedEither,
  type SerializedEither,
} from '@big-time/yeet/result'

type User = { id: string }

const parsed = JSON.parse(json) as SerializedEither<string, User>

if (isSerializedEither(parsed)) {
  const result = fromJSON(parsed)
  // inferred: Either<string | Rejected, User>
}
```

`isSerializedEither(value)` detects yeet's strict outer envelope. It does not
validate nested payloads; that is what schemas are for.

## Validating untrusted JSON

A server can send a perfectly valid refusal. Keep two questions separate.
Did we understand the message? If so, did the request succeed?

The example uses Zod for the payloads. Any Standard Schema v1 validator
works. Start with a decoded `unknown` value. For a raw HTTP response,
[`json(response, { maxBytes })`](streams.md#bounded-bodies) can handle the
byte limit and JSON syntax first.

```ts
import { eitherSchema, serializedEitherSchema } from '@big-time/yeet/schema'
import * as z from 'zod'

const ApiError = z.object({
  code: z.string(),
  message: z.string(),
})

const User = z.object({
  id: z.string(),
  email: z.email(),
})

type ApiError = z.infer<typeof ApiError>
type User = z.infer<typeof User>

const SerializedUserResult = serializedEitherSchema({
  error: ApiError,
  value: User,
})
// inferred: SerializedEitherSchema<ApiError, User>

const HydratedUserResult = eitherSchema({
  error: ApiError,
  value: User,
})
// inferred: EitherSchema<ApiError, User>
```

```ts
import { parse } from '@big-time/yeet/schema'

const message: unknown = {
  _tag: 'Left',
  error: { code: 'Denied', message: 'Ask the account owner' },
}

const decoded = await parse(HydratedUserResult, message)
// decoded: Either<InvalidInput | Rejected, Either<ApiError, User>>
```

This returns `Right(Left({ code: 'Denied', … }))`. The outer `Right` says
the envelope is valid. The inner `Left` is the server's answer. Remove
`message` from the error payload and the **outer** result becomes
`Left<InvalidInput>`. A validator defect produces `Left<Rejected>`.

### Choose the transport shape

If a framework calls Standard Schema directly, choose its output shape at
the boundary. Here `input` is the decoded response.

```ts
const parsed = await SerializedUserResult['~standard'].validate(input)
const hydrated = await HydratedUserResult['~standard'].validate(input)
// hydrated.value on success: Either<ApiError, User>
```

`serializedEitherSchema` returns the plain transport shape:

```ts
if (parsed.issues === undefined) {
  // parsed.value: SerializedEither<ApiError, User>
  if (parsed.value._tag === 'Left') {
    const error = parsed.value.error // error: ApiError
  }
}
```

`eitherSchema` validates the same JSON, then hydrates the output into real
`Left` / `Right` instances:

```ts
if (hydrated.issues === undefined) {
  // hydrated.value: Either<ApiError, User>
  if (hydrated.value._tag === 'Right') {
    const user = hydrated.value.value // user: User
  }
}
```

Nested schemas are optional. Without them, `yeet` validates the outer
`{ _tag, error | value }` envelope and leaves the payload as `unknown`.

## Scoped results

A scoped job can report a domain failure, `Aborted`,
`Rejected`, and `Suppressed`. Use `exitErrorSchema`, `serializedExitSchema`, and
`exitSchema` when you want that whole outcome to be a portable value.

```ts
import { exitSchema, serializedExitSchema } from '@big-time/yeet/schema'

const SerializedUserExit = serializedExitSchema({
  error: ApiError,
  value: User,
})
// inferred: SerializedExitSchema<ApiError, User>

const HydratedUserExit = exitSchema({
  error: ApiError,
  value: User,
})
// inferred: ExitSchema<ApiError, User>
// validates Left<ApiError | Aborted | Rejected | Suppressed> | Right<User>
```

A failed release can be the only failure, the first failure during
cleanup, or one of several later failures. Declare it once with
`exitSchema({ error: InvalidData, release: FlushFailed })`. The same
options work with `serializedExitSchema` and `exitErrorSchema`.

| Position                              | Accepted failures                     |
| ------------------------------------- | ------------------------------------- |
| Direct failure or `Suppressed.error`  | Built-in exits, `error` and `release` |
| Each entry of `Suppressed.suppressed` | `Rejected` and `release`              |

Yeet recognizes built-in exits first. For other primary failures it tries
`error` first, then `release` if validation reports issues. The first
successful transform wins. If both fail, the issues retain their paths.
A throwing or rejecting validator still reports a defect. Use `reason`
and `cause` to validate cancellation and rejection payloads.

**Migrating from 0.13.** Rename the schema option `suppressed` to
`release` and remove the duplicate release branch from `error`. The JSON
field stays `suppressed`. [The night shift](nightmare-korvatunturi.md)
decodes tangled reins both alone and alongside a forged letter.

## Exporting JSON Schema

Runtime validation and JSON Schema export are separate capabilities.
If a nested schema only implements validation, its JSON Schema slot is
`{}`. The exported description accepts anything in that slot.

For a transforming schema, clients need the input shape and consumers need
the output shape. This adapter exposes both through Zod's `toJSONSchema`.

```ts
import { serializedEitherSchema } from '@big-time/yeet/schema'
import * as z from 'zod'

type JsonSchema = Record<string, unknown>
type JsonSchemaOptions = {
  readonly target: 'draft-2020-12' | 'draft-07' | 'openapi-3.0'
}

const withZodJsonSchema = <Schema extends z.ZodType>(
  schema: Schema,
): typeof schema & {
  readonly '~standard': (typeof schema)['~standard'] & {
    readonly jsonSchema: {
      readonly input: (options: JsonSchemaOptions) => JsonSchema
      readonly output: (options: JsonSchemaOptions) => JsonSchema
    }
  }
} => ({
  ...schema,
  '~standard': {
    ...schema['~standard'],
    jsonSchema: {
      input: (options: JsonSchemaOptions) =>
        z.toJSONSchema(schema, { target: options.target, io: 'input' }),
      output: (options: JsonSchemaOptions) =>
        z.toJSONSchema(schema, { target: options.target }),
    },
  },
})

const SerializedUserResult = serializedEitherSchema({
  error: withZodJsonSchema(ApiError),
  value: withZodJsonSchema(User),
})
// inferred: SerializedEitherSchema<ApiError, User>

const jsonSchema = SerializedUserResult['~standard'].jsonSchema.output({
  target: 'draft-2020-12',
})
// inferred: JsonSchema
```

For TypeBox, compile the schemas into validators that expose `~standard`.

```ts
import { serializedEitherSchema } from '@big-time/yeet/schema'
import { Type } from '@sinclair/typebox'
import { Compile } from '@sinclair/typemap'

const ApiError = Compile(
  Type.Object({
    code: Type.String(),
    message: Type.String(),
  }),
)

const User = Compile(
  Type.Object({
    id: Type.String(),
    email: Type.String({ format: 'email' }),
  }),
)

const SerializedUserResult = serializedEitherSchema({
  error: ApiError,
  value: User,
})
// inferred: SerializedEitherSchema<ApiError, User>
```

When the nested schemas implement Standard JSON Schema, `yeet` includes their
JSON Schema inside the exported `Either` envelope. That gives you a portable
shape for API docs, structured outputs, form builders, or any other bit of
software that enjoys receiving small rectangles of truth.

---

[Guide](README.md) · [Read a stream of messages](streams.md)
