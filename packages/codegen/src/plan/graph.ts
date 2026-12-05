import type { ContractIR, ExposedContract, SchemaNode } from "@frontspan/core";
import { type Problems, compare, sortedSet } from "../internal/validation.js";

export function endpointEdges(endpoint: ExposedContract): string[] {
  const edges = endpoint.parameters.map(({ schema }) => schema);
  const addMedia = ({ schema }: { schema?: string }) => {
    if (schema !== undefined) edges.push(schema);
  };
  endpoint.request?.media.forEach(addMedia);
  for (const response of [...endpoint.success, ...endpoint.errors]) {
    response.media.forEach(addMedia);
    edges.push(...Object.values(response.headers));
  }
  return sortedSet(edges);
}

export function schemaEdges(schema: SchemaNode): string[] {
  const edges = [
    ...Object.values(schema.properties ?? {}),
    ...Object.values(schema.discriminator?.mapping ?? {}),
    ...(schema.prefixItems ?? []),
    ...(schema.allOf ?? []),
    ...(schema.anyOf ?? []),
    ...(schema.oneOf ?? []),
  ];
  if (schema.ref !== undefined) edges.push(schema.ref);
  if (schema.items !== undefined) edges.push(schema.items);
  if (typeof schema.additionalProperties === "string")
    edges.push(schema.additionalProperties);
  return sortedSet(edges);
}

export type ReachableSchema = {
  schema: SchemaNode;
  edges: readonly string[];
  domains: Set<string>;
};

export function reachableSchemas(
  endpoints: readonly ExposedContract[],
  schemas: ContractIR["schemas"],
  problems: Problems,
): Map<string, ReachableSchema> {
  const result = new Map<string, ReachableSchema>();
  const roots = new Map<string, string[]>();
  for (const endpoint of endpoints) {
    const edges = endpointEdges(endpoint);
    const pending = roots.get(endpoint.domain);
    if (pending) pending.push(...edges);
    else roots.set(endpoint.domain, edges);
  }
  for (const [domain, pending] of [...roots].sort(([a], [b]) =>
    compare(a, b),
  )) {
    const visited = new Set<string>();
    // A domain reaching any member of a recursive component reaches all of it.
    // Propagate that domain through ID edges rather than recursing or splitting the SCC.
    for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
      if (visited.has(id)) continue;
      visited.add(id);
      let node = result.get(id);
      if (!node) {
        if (!Object.hasOwn(schemas, id)) {
          problems.report(
            "GEN_SCHEMA_MISSING",
            "A selected schema reference has no target in the selected IR.",
          );
          continue;
        }
        const schema = schemas[id];
        if (schema.id !== id)
          problems.report(
            "GEN_SCHEMA_ID",
            "A reachable schema ID disagrees with its IR key.",
          );
        if (schema.unsupported?.length || schema.prefixItems !== undefined) {
          problems.report(
            "GEN_UNSUPPORTED_SCHEMA",
            "A reachable schema contains unsupported keywords.",
          );
        }
        node = { schema, edges: schemaEdges(schema), domains: new Set() };
        result.set(id, node);
      }
      node.domains.add(domain);
      pending.push(...node.edges);
    }
  }
  return result;
}

export function cyclicAnonymousSchemas(
  schemas: ReadonlyMap<string, ReachableSchema>,
  named: ReadonlySet<string>,
): Set<string> {
  // Named bindings already break recursion through them. Find SCCs in the
  // remaining graph so acyclic anonymous wrappers need no exported alias.
  const forward = new Map<string, string[]>();
  const reverse = new Map<string, string[]>();
  for (const [id, { edges }] of schemas) {
    if (named.has(id)) continue;
    const anonymous = edges.filter((edge) => !named.has(edge));
    forward.set(id, anonymous);
    for (const edge of anonymous) {
      const parents = reverse.get(edge);
      if (parents) parents.push(id);
      else reverse.set(edge, [id]);
    }
  }

  const visited = new Set<string>();
  const finished: string[] = [];
  for (const id of forward.keys()) {
    if (visited.has(id)) continue;
    const pending: [id: string, childrenVisited: boolean][] = [[id, false]];
    for (
      let visit = pending.pop();
      visit !== undefined;
      visit = pending.pop()
    ) {
      const [current, childrenVisited] = visit;
      if (childrenVisited) finished.push(current);
      else if (!visited.has(current)) {
        visited.add(current);
        pending.push([current, true]);
        for (const child of forward.get(current)!) pending.push([child, false]);
      }
    }
  }

  const cyclic = new Set<string>();
  visited.clear();
  for (const id of finished.reverse()) {
    if (visited.has(id)) continue;
    const component: string[] = [];
    const pending = [id];
    for (
      let current = pending.pop();
      current !== undefined;
      current = pending.pop()
    ) {
      if (visited.has(current)) continue;
      visited.add(current);
      component.push(current);
      for (const parent of reverse.get(current) ?? []) pending.push(parent);
    }
    if (component.length > 1 || forward.get(id)!.includes(id)) {
      for (const member of component) cyclic.add(member);
    }
  }
  return cyclic;
}
