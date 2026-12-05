import type { SchemaNode } from "@frontspan/core";
import { canonicalJson, semanticSchema } from "../plan/canonical.js";
import { schemaEdges } from "../plan/graph.js";

export type DirectionResult =
  "unchanged" | "compatible" | "breaking" | "review-required";
export type SchemaGraph = Readonly<Record<string, SchemaNode>>;

export const same = (a: unknown, b: unknown) =>
  canonicalJson(a) === canonicalJson(b);

export function reachable(graph: SchemaGraph, roots: readonly string[]) {
  const visited = new Map<string, SchemaNode>();
  const pending = [...roots];
  while (pending.length) {
    const id = pending.pop()!;
    if (visited.has(id)) continue;
    const node = Object.hasOwn(graph, id) ? graph[id] : undefined;
    if (!node) throw new Error("Missing verified schema edge");
    visited.set(id, node);
    pending.push(...schemaEdges(node));
  }
  return visited;
}

function simple(node: SchemaNode) {
  const spec = semanticSchema(node);
  const allowed =
    node.types?.[0] === "object"
      ? ["id", "types", "properties", "required", "additionalProperties"]
      : node.ref !== undefined
        ? ["id", "ref"]
        : ["id", "types", "enum"];
  if (Object.keys(spec).some((key) => !allowed.includes(key))) return false;
  if (node.ref !== undefined) return true;
  if (node.types?.length !== 1) return false;
  if (node.types[0] === "object") {
    return (
      node.additionalProperties === false &&
      (node.required ?? []).every((key) =>
        Object.hasOwn(node.properties ?? {}, key),
      )
    );
  }
  return (
    node.types[0] === "string" &&
    !!node.enum?.length &&
    node.enum.every((item) => typeof item === "string")
  );
}

// A finite witness exists only when every required edge can terminate.
// Optional recursive edges may lead back to a productive node.
function productive(nodes: ReadonlyMap<string, SchemaNode>) {
  const parents = new Map<string, string[]>();
  const remaining = new Map<string, number>();
  const ready: string[] = [];
  for (const [id, node] of nodes) {
    const required = new Set(
      node.ref !== undefined
        ? [node.ref]
        : (node.required ?? []).map((key) => node.properties![key]),
    );
    remaining.set(id, required.size);
    if (!required.size) ready.push(id);
    for (const child of required) {
      const entries = parents.get(child) ?? [];
      entries.push(id);
      parents.set(child, entries);
    }
  }
  for (let i = 0; i < ready.length; i++) {
    for (const parent of parents.get(ready[i]) ?? []) {
      const count = remaining.get(parent)! - 1;
      remaining.set(parent, count);
      if (!count) ready.push(parent);
    }
  }
  return ready.length === nodes.size;
}

/** Prove inclusion only on unchanged positive edges with enum or requiredness deltas. */
export function compareDirection(
  oldGraph: SchemaGraph,
  nextGraph: SchemaGraph,
  oldRoots: readonly string[],
  nextRoots: readonly string[],
  direction: "request" | "response",
): DirectionResult {
  if (!same(oldRoots, nextRoots)) return "review-required";
  const before = reachable(oldGraph, oldRoots);
  const after = reachable(nextGraph, nextRoots);
  const changed = [...before].filter(([id, node]) => {
    const next = after.get(id);
    return !next || !same(semanticSchema(node), semanticSchema(next));
  });
  if (changed.length === 0 && before.size === after.size) return "unchanged";
  if (
    before.size !== after.size ||
    ![...before.values(), ...after.values()].every(simple) ||
    !productive(before) ||
    !productive(after)
  )
    return "review-required";
  let excluded = false;
  for (const [id, oldNode] of changed) {
    const next = after.get(id);
    if (!next) return "review-required";
    const {
      enum: oldEnum,
      required: oldRequired,
      ...oldShape
    } = semanticSchema(oldNode);
    const {
      enum: nextEnum,
      required: nextRequired,
      ...nextShape
    } = semanticSchema(next);
    if (!same(oldShape, nextShape)) return "review-required";
    const [input, output] =
      direction === "request"
        ? [
            [oldEnum, oldRequired],
            [nextEnum, nextRequired],
          ]
        : [
            [nextEnum, nextRequired],
            [oldEnum, oldRequired],
          ];
    const accepted = new Set(output[0]);
    if (input[0]?.some((item) => !accepted.has(item))) excluded = true;
    const required = new Set(input[1]);
    if (output[1]?.some((key) => !required.has(key))) excluded = true;
  }
  return excluded ? "breaking" : "compatible";
}
