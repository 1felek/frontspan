import type { ExposedContract, SchemaNode } from "@frontspan/core";
import { compare, sortedSet } from "../internal/validation.js";

export class InvalidCanonicalInput extends Error {}

function quote(value: string): string {
  if (!value.isWellFormed()) throw new InvalidCanonicalInput();
  return JSON.stringify(value);
}

export function canonicalJson(
  value: unknown,
  active = new Set<object>(),
): string {
  if (value === null || typeof value === "boolean")
    return JSON.stringify(value);
  if (typeof value === "string") return quote(value);
  if (
    typeof value === "number" &&
    Number.isFinite(value) &&
    (!Number.isInteger(value) || Number.isSafeInteger(value))
  ) {
    return JSON.stringify(value);
  }
  if (typeof value !== "object" || active.has(value))
    throw new InvalidCanonicalInput();
  const prototype: unknown = Object.getPrototypeOf(value);
  if (
    !Array.isArray(value) &&
    prototype !== Object.prototype &&
    prototype !== null
  ) {
    throw new InvalidCanonicalInput();
  }
  active.add(value);
  try {
    if (Array.isArray(value))
      return `[${Array.from(value, (item: unknown) => canonicalJson(item, active)).join(",")}]`;
    return `{${Object.entries(value)
      .filter(([, child]) => child !== undefined)
      .sort(([a], [b]) => compare(a, b))
      .map(([key, child]) => `${quote(key)}:${canonicalJson(child, active)}`)
      .join(",")}}`;
  } finally {
    active.delete(value);
  }
}

export function semanticSchema({
  types,
  enum: choices,
  required,
  ...fields
}: SchemaNode) {
  return {
    ...Object.fromEntries(
      Object.entries(fields).filter(([key]) => key !== "origin"),
    ),
    ...(types !== undefined && { types: sortedSet(types) }),
    // Store canonical literal encodings in the hash projection only. The emitter reads the original IR.
    ...(choices !== undefined && {
      enum: sortedSet(choices.map((choice) => canonicalJson(choice))),
    }),
    ...(required !== undefined && { required: sortedSet(required) }),
  };
}

export function semanticEndpoint(endpoint: ExposedContract) {
  return {
    id: endpoint.id,
    domain: endpoint.domain,
    name: endpoint.name,
    parameters: endpoint.parameters
      .map(({ name, in: location, required, schema }) => ({
        name,
        in: location,
        required,
        schema,
      }))
      .sort((a, b) => compare(a.in, b.in) || compare(a.name, b.name)),
    request: endpoint.request,
    success: endpoint.success,
    errors: endpoint.errors,
    responseKind: endpoint.responseKind,
    responseMapping: endpoint.responseMapping,
  };
}
