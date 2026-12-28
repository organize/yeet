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

// Traverse the graph once, even when a generated trial needs three
// independent copies. A reference to a previously visited node selects
// its counterpart in the same copy, including back edges and map keys.
export function copyData<T>(value: T): Either<Rejected, T>
export function copyData<T>(value: T, count: 3): Either<Rejected, [T, T, T]>
export function copyData(
  value: unknown,
  count: 1 | 3 = 1,
): Either<Rejected, unknown> {
  const seen = new Map<object, object[]>()

  function copies<T>(create: () => T): T[] {
    return count === 1 ? [create()] : [create(), create(), create()]
  }

  function copy(item: unknown): Either<Rejected, unknown[]> {
    if (typeof item === 'function')
      return toRejectedLeft(new TypeError('Expected data, received a function'))
    if (item === null || typeof item !== 'object')
      return right(copies(() => item))
    const previous = seen.get(item)
    if (previous) return right(previous)

    const prototype: object | null = Object.getPrototypeOf(item)
    let targets: object[]
    if (Array.isArray(item) && prototype === Array.prototype)
      targets = copies(() => [])
    else if (prototype === Object.prototype) targets = copies(() => ({}))
    else if (
      prototype === null ||
      prototype === Left.prototype ||
      prototype === Right.prototype
    )
      targets = copies(() => {
        const target: object = Object.create(prototype)
        return target
      })
    else if (
      item instanceof Error &&
      (prototype === Error.prototype ||
        prototype === TypeError.prototype ||
        prototype === RangeError.prototype ||
        prototype === ReferenceError.prototype ||
        prototype === SyntaxError.prototype ||
        prototype === URIError.prototype ||
        prototype === EvalError.prototype)
    )
      targets = copies(() => {
        const error = new Error()
        Object.setPrototypeOf(error, prototype)
        return error
      })
    else if (item instanceof Date && prototype === Date.prototype)
      targets = copies(() => new Date(Date.prototype.getTime.call(item)))
    else if (item instanceof Map && prototype === Map.prototype) {
      const maps = copies(() => new Map<unknown, unknown>())
      seen.set(item, maps)
      for (const [k, v] of Map.prototype.entries.call(item)) {
        const key = copy(k)
        if (key._tag === 'Left') return key
        const data = copy(v)
        if (data._tag === 'Left') return data
        for (let i = 0; i < count; i++)
          maps[i]!.set(key.value[i], data.value[i])
      }
      targets = maps
    } else if (item instanceof Set && prototype === Set.prototype) {
      const sets = copies(() => new Set<unknown>())
      seen.set(item, sets)
      for (const v of Set.prototype.values.call(item)) {
        const data = copy(v)
        if (data._tag === 'Left') return data
        for (let i = 0; i < count; i++) sets[i]!.add(data.value[i])
      }
      targets = sets
    } else
      return toRejectedLeft(
        new TypeError(
          'Expected schedule data. Project class instances to plain records.',
        ),
      )

    seen.set(item, targets)
    const first = targets[0]!
    for (const key of Reflect.ownKeys(item)) {
      let descriptor = Object.getOwnPropertyDescriptor(item, key)
      // V8 exposes the native error stack as a lazy own accessor.
      if (
        key === 'stack' &&
        first instanceof Error &&
        descriptor?.get &&
        descriptor.get === Object.getOwnPropertyDescriptor(first, key)?.get
      ) {
        descriptor = {
          configurable: !!descriptor.configurable,
          enumerable: !!descriptor.enumerable,
          writable: true,
          value: descriptor.get.call(item),
        }
      }
      if (!descriptor || !('value' in descriptor))
        return toRejectedLeft(
          new TypeError(`Expected a data property at ${String(key)}`),
        )
      const value: unknown = descriptor.value
      let children: unknown[] | undefined
      if (
        typeof value === 'function' ||
        (value !== null && typeof value === 'object')
      ) {
        const child = copy(value)
        if (child._tag === 'Left') return child
        children = child.value
      }

      // Keep inherited names (including __proto__), array length, and
      // non-default attributes on the descriptor path.
      const assign =
        descriptor.enumerable &&
        descriptor.writable &&
        descriptor.configurable &&
        !(key in first)
      for (let i = 0; i < count; i++) {
        const target = targets[i]!
        if (children) descriptor.value = children[i]
        if (assign) Reflect.set(target, key, descriptor.value)
        else Object.defineProperty(target, key, descriptor)
      }
    }
    if (!Object.isExtensible(item))
      for (const target of targets) Object.preventExtensions(target)
    return right(targets)
  }

  try {
    const result = copy(value)
    return result._tag === 'Right' && count === 1
      ? right(result.value[0])
      : result
  } catch (cause) {
    return toRejectedLeft(cause)
  }
}
