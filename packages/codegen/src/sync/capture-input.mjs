import { types } from "node:util";

// Read intrinsic slots, not shadowable properties, iterators or Buffer.slice().
const typedArray = Object.getPrototypeOf(Uint8Array.prototype);

/** @param {unknown} value @param {number} limit */
export function copyBytes(value, limit) {
  if (!types.isUint8Array(value)) throw new TypeError();
  const length = Reflect.get(typedArray, "byteLength", value);
  if (
    !length ||
    length > limit ||
    types.isSharedArrayBuffer(Reflect.get(typedArray, "buffer", value))
  )
    throw new TypeError();
  return new Uint8Array(value);
}

/** @param {unknown} value @param {number} length @returns {unknown[]} */
export function denseArray(value, length) {
  if (
    types.isProxy(value) ||
    !Array.isArray(value) ||
    value.length !== length ||
    Reflect.ownKeys(value).length !== length + 1
  )
    throw new TypeError();
  return Array.from({ length }, (_, index) => {
    const item = Object.getOwnPropertyDescriptor(value, index);
    if (!item?.enumerable || !Object.hasOwn(item, "value"))
      throw new TypeError();
    return item.value;
  });
}

/** @param {object} value @param {string[]} keys */
export function checkScope(value, keys) {
  if (
    types.isProxy(value) ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Reflect.ownKeys(value).length !== keys.length
  )
    throw new TypeError();
  for (const key of keys) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field?.enumerable || typeof field.value !== "string")
      throw new TypeError();
  }
}
