import type { Artifact } from "../internal/contracts.js";
import { artifactPin } from "./baseline-lock.js";
import { same } from "./diff-direction.js";

export type Seed = readonly ["endpoint" | "schema" | "artifact", string];
type Edges = Map<string, Set<string>>;
const key = (seed: Seed) => JSON.stringify(seed);

export function reverseEdge(graph: Edges, dependency: Seed, dependent: Seed) {
  const from = key(dependency);
  const next = graph.get(from) ?? new Set<string>();
  next.add(key(dependent));
  graph.set(from, next);
}

export function artifactEdges(graph: Edges, artifacts: readonly Artifact[]) {
  for (const artifact of artifacts) {
    const target: Seed = ["artifact", artifact.path];
    for (const path of artifact.dependencies)
      reverseEdge(graph, ["artifact", path], target);
    for (const [kind, id] of artifact.owners)
      if (kind !== "domain") reverseEdge(graph, [kind, id], target);
  }
}

export function reverseImpact(graph: Edges, seeds: readonly Seed[]) {
  const pending = seeds.map(key);
  const visited = new Set<string>();
  const endpoints = new Set<string>();
  const artifacts = new Set<string>();
  while (pending.length) {
    const node = pending.pop()!;
    if (visited.has(node)) continue;
    visited.add(node);
    const [kind, id] = JSON.parse(node) as Seed;
    if (kind === "endpoint") endpoints.add(id);
    if (kind === "artifact") artifacts.add(id);
    for (const dependent of graph.get(node) ?? []) pending.push(dependent);
  }
  return { endpoints, artifacts };
}

/** These are observations of finalized outputs, not operations or expected filesystem states. */
export function artifactDelta(
  oldFiles: readonly Artifact[],
  nextFiles: readonly Artifact[],
) {
  const old = new Map(oldFiles.map((file) => [file.path, file]));
  const next = new Map(nextFiles.map((file) => [file.path, file]));
  return [...new Set([...old.keys(), ...next.keys()])].sort().map((path) => {
    const before = old.get(path);
    const after = next.get(path);
    const oldPin = before && artifactPin(before);
    const nextPin = after && artifactPin(after);
    return {
      path,
      oldDigest: oldPin?.digest ?? null,
      nextDigest: nextPin?.digest ?? null,
      bytesChanged: oldPin?.digest !== nextPin?.digest,
      ownershipChanged: !same(oldPin?.owners ?? null, nextPin?.owners ?? null),
      structureChanged:
        before?.kind !== after?.kind ||
        !same(
          [...(before?.dependencies ?? [])].sort(),
          [...(after?.dependencies ?? [])].sort(),
        ),
    };
  });
}
