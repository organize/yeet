// keyof a union only includes shared keys. Distribute first so an
// alternative record cannot silently lose its own failure types.
export type NamedMember<T> = T extends unknown ? NonNullable<T[keyof T]> : never
export type NamedInputs<T> = T extends (...args: never[]) => unknown ? never : T

// Match select and broadcast. Snapshot keys before launch but read each
// value at its normal launch point, where a throwing getter is handled.
export function inputKeys(inputs: object): (string | symbol)[] {
  return Reflect.ownKeys(inputs).filter((key) =>
    Object.prototype.propertyIsEnumerable.call(inputs, key),
  )
}

// Define data properties in input order even if jobs settled in reverse.
// Assignment would invoke the inherited __proto__ setter.
export function namedValues(
  keys: readonly PropertyKey[],
  values: readonly unknown[],
): Record<PropertyKey, unknown> {
  const result = {}
  for (let i = 0; i < keys.length; i++)
    Object.defineProperty(result, keys[i]!, {
      value: values[i],
      enumerable: true,
      writable: true,
      configurable: true,
    })
  return result
}
