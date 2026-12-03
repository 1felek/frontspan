import type { SchemaNode } from "@frontspan/core";
import type { Json } from "../internal/contracts.js";
import { isArray } from "./context.js";

const scalar = 1;
const scalarArray = 2;
const nonScalarArray = 4;
const other = 8;
const array = scalarArray | nonScalarArray;
const unknown = scalar | array | other;

function literalShape(value: Json): number {
  if (isArray(value)) {
    return value.every((item) => item !== null && typeof item !== "object")
      ? scalarArray
      : nonScalarArray;
  }
  return value === null || typeof value === "object" ? other : scalar;
}

function localShapes(node: SchemaNode): number {
  if (node.booleanSchema === false) return 0;
  let shapes = unknown;
  if (node.types !== undefined) {
    shapes = node.types.reduce(
      (mask, type) =>
        mask |
        (type === "array"
          ? array
          : type === "object" || type === "null"
            ? other
            : scalar),
      0,
    );
  }
  if (node.enum !== undefined)
    shapes &= node.enum.reduce<number>(
      (mask, value) => mask | literalShape(value),
      0,
    );
  if (node.const !== undefined) shapes &= literalShape(node.const);
  return shapes;
}

export function parameterWireShapes(schemas: Record<string, SchemaNode>) {
  const nodes = Object.values(schemas);
  const masks = new Map(nodes.map((node) => [node.id, localShapes(node)]));
  const dependents = new Map<string, Set<SchemaNode>>();
  const maskOf = (id: string) => masks.get(id) ?? unknown;
  const itemsOf = (node: SchemaNode) =>
    node.prefixItems === undefined ? node.items : undefined;
  for (const node of nodes) {
    for (const edge of [
      node.ref,
      itemsOf(node),
      ...(node.allOf ?? []),
      ...(node.anyOf ?? []),
      ...(node.oneOf ?? []),
    ]) {
      if (edge === undefined) continue;
      const waiting = dependents.get(edge) ?? new Set<SchemaNode>();
      waiting.add(node);
      dependents.set(edge, waiting);
    }
  }

  // Each mask over-approximates the possible value shapes, not schema validity.
  // Start with local constraints and remove bits only when an edge proves it.
  // A bit can be removed at most once per node, so cycles converge without recursion.
  const pending = new Set(nodes);
  for (const node of pending) {
    pending.delete(node);
    const previous = maskOf(node.id);
    let next = previous;
    if (node.ref !== undefined) next &= maskOf(node.ref);
    for (const edge of node.allOf ?? []) next &= maskOf(edge);
    for (const alternatives of [node.anyOf, node.oneOf]) {
      // Ignoring oneOf exclusivity can keep a shape possible, but cannot hide one.
      if (alternatives !== undefined)
        next &= alternatives.reduce((mask, edge) => mask | maskOf(edge), 0);
    }
    const items = itemsOf(node);
    // `items` only restricts arrays. Even impossible items permit an empty array.
    if (items !== undefined && (maskOf(items) & ~scalar) === 0)
      next &= ~nonScalarArray;
    if (next === previous) continue;
    masks.set(node.id, next);
    for (const dependent of dependents.get(node.id) ?? [])
      pending.add(dependent);
  }

  return (schema: string, query: boolean): boolean => {
    const shapes = maskOf(schema);
    // A single query value cannot distinguish a scalar from a one-element array.
    return (
      shapes === 0 || shapes === scalar || (query && shapes === scalarArray)
    );
  };
}
