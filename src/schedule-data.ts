import { toRejectedLeft, type Rejected } from './async.ts'
import { Left, Right, right, type Either } from './either.ts'

// A top-level map, for instance, would silently compare as two empty
// records. Require a record at the boundary, with rich data inside it.
export function copyObservations<T>(value: T): Either<Rejected, T> {
  try {
    if (value !== null && typeof value === 'object') {
      const proto: object | null = Object.getPrototypeOf(value)
      if (proto === null || proto === Object.prototype) return copyData(value)
    }
    return toRejectedLeft(new TypeError('Expected a plain observation record'))
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}

// structuredClone erases the prototypes of Left and Right, and can silently
// turn a class with private state into an empty record. Copy data only.
// Preserve aliases within a run, including cycles, but never between runs.
export function copyData<T>(value: T): Either<Rejected, T>
export function copyData(value: unknown): Either<Rejected, unknown> {
  const seen = new Map<object, object>()

  function copy(item: unknown): Either<Rejected, unknown> {
    if (typeof item === 'function')
      return toRejectedLeft(new TypeError('Expected data, received a function'))
    if (item === null || typeof item !== 'object') return right(item)
    const previous = seen.get(item)
    if (previous) return right(previous)

    const prototype: object | null = Object.getPrototypeOf(item)
    let target: object
    if (Array.isArray(item) && prototype === Array.prototype) target = []
    else if (
      prototype === Object.prototype ||
      prototype === null ||
      prototype === Left.prototype ||
      prototype === Right.prototype
    )
      target = Object.create(prototype)
    else if (
      item instanceof Error &&
      (prototype === Error.prototype ||
        prototype === TypeError.prototype ||
        prototype === RangeError.prototype ||
        prototype === ReferenceError.prototype ||
        prototype === SyntaxError.prototype ||
        prototype === URIError.prototype ||
        prototype === EvalError.prototype)
    ) {
      target = new Error()
      Object.setPrototypeOf(target, prototype)
    } else if (item instanceof Date && prototype === Date.prototype)
      target = new Date(Date.prototype.getTime.call(item))
    else if (item instanceof Map && prototype === Map.prototype) {
      const entries = new Map<unknown, unknown>()
      seen.set(item, entries)
      for (const [k, v] of item) {
        const key = copy(k)
        if (key._tag === 'Left') return key
        const data = copy(v)
        if (data._tag === 'Left') return data
        entries.set(key.value, data.value)
      }
      target = entries
    } else if (item instanceof Set && prototype === Set.prototype) {
      const entries = new Set<unknown>()
      seen.set(item, entries)
      for (const v of item) {
        const data = copy(v)
        if (data._tag === 'Left') return data
        entries.add(data.value)
      }
      target = entries
    } else
      return toRejectedLeft(
        new TypeError(
          'Expected schedule data. Project class instances to plain records.',
        ),
      )

    seen.set(item, target)
    for (const key of Reflect.ownKeys(item)) {
      const descriptor = Object.getOwnPropertyDescriptor(item, key)
      // V8 exposes the native error stack as a lazy own accessor.
      if (
        target instanceof Error &&
        key === 'stack' &&
        descriptor?.get &&
        descriptor.get === Object.getOwnPropertyDescriptor(target, key)?.get
      ) {
        Object.defineProperty(target, key, {
          configurable: !!descriptor.configurable,
          enumerable: !!descriptor.enumerable,
          writable: true,
          value: descriptor.get.call(item),
        })
        continue
      }
      if (!descriptor || !('value' in descriptor))
        return toRejectedLeft(
          new TypeError(`Expected a data property at ${String(key)}`),
        )
      const child = copy(descriptor.value)
      if (child._tag === 'Left') return child
      Object.defineProperty(target, key, { ...descriptor, value: child.value })
    }
    if (!Object.isExtensible(item)) Object.preventExtensions(target)
    return right(target)
  }

  try {
    return copy(value)
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}
