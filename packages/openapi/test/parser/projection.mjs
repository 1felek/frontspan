import { types } from "node:util";
import { isForbiddenKey, limits, Rejection } from "./admission.mjs";

// Only for already-admitted decoded JSON. Byte, document and reference caps belong to admission.
export function projectValidationInput(source) {
  let nodes = 0;
  const seen = new WeakSet();
  function copy(value, depth) {
    if (++nodes > limits.nodes) throw new Rejection("NODES");
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      Number.isFinite(value)
    )
      return value;
    if (typeof value !== "object" || types.isProxy(value))
      throw new Rejection("NON_JSON_VALUE");
    if (depth >= limits.depth) throw new Rejection("DEPTH");
    if (seen.has(value)) throw new Rejection("SHARED_OR_CYCLIC_VALUE");
    seen.add(value);

    const array = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    if (
      array
        ? prototype !== Array.prototype
        : prototype !== null && prototype !== Object.prototype
    )
      throw new Rejection("NON_JSON_VALUE");
    const remaining = limits.nodes - nodes;
    if (array && value.length > remaining) throw new Rejection("NODES");
    const keys = Reflect.ownKeys(value);
    if (array && keys.length !== value.length + 1)
      throw new Rejection("NON_JSON_VALUE");
    if (!array && keys.length > remaining) throw new Rejection("NODES");
    const result = array ? [] : {};
    for (const [index, key] of keys.entries()) {
      if (isForbiddenKey(key)) throw new Rejection("FORBIDDEN_KEY");
      if (array && key === "length") continue;
      if (typeof key !== "string" || (array && key !== String(index)))
        throw new Rejection("NON_JSON_VALUE");
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (!property.enumerable || !Object.hasOwn(property, "value"))
        throw new Rejection("NON_JSON_VALUE");
      Object.defineProperty(result, key, {
        value: copy(property.value, depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return result;
  }
  return copy(source, 0);
}

export function validateProjected(source, validate) {
  return validate(projectValidationInput(source));
}
