import type {
  ExposedContract,
  Response,
  SourceOperation,
} from "@frontspan/core";
import type { Artifact, Outcome } from "../internal/contracts.js";
import { sha256 } from "../internal/digest.mjs";
import { Problems, validateArtifactGraph } from "../internal/validation.js";
import { canonicalJson } from "../plan/canonical.js";
import { schemaEdges } from "../plan/graph.js";
import { compareDirection, same, type SchemaGraph } from "./diff-direction.js";
import {
  artifactDelta,
  artifactEdges,
  reverseEdge,
  reverseImpact,
  type Seed,
} from "./diff-impact.js";
import { observePublicSurface, type ObservedExport } from "./public-surface.js";
import type { VerifiedSnapshot } from "./snapshot.js";

export type Classification =
  "metadata-only" | "compatible" | "review-required" | "breaking" | "invalid";
export type Severity = Exclude<Classification, "invalid">;
type Boundary = "source" | "exposed" | "public" | "artifact" | "context";
export type Change = Readonly<{
  id: string;
  boundary: Boundary;
  kind: string;
  severity: Severity;
}>;
// Internal comparison inputs are supplied by verified snapshot/replay, not the writer.
type Evidence = Readonly<{
  snapshots: Readonly<Record<string, VerifiedSnapshot>>;
  artifacts: readonly Artifact[];
  contextDigest: string;
}>;
const sha = /^sha256:[a-f0-9]{64}$/u;
const ranks = [
  "metadata-only",
  "compatible",
  "review-required",
  "breaking",
] as const;
const union = (a: object, b: object) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
const own = <T>(record: Readonly<Record<string, T>>, key: string) =>
  Object.hasOwn(record, key) ? record[key] : undefined;
const responses = (items: Response[]) =>
  items.flatMap(({ media, headers }) => [
    ...media.flatMap(({ schema }) => (schema === undefined ? [] : [schema])),
    ...Object.keys(headers)
      .sort()
      .map((key) => headers[key]),
  ]);
const requestRoots = ({
  parameters,
  request,
}: ExposedContract | SourceOperation) => [
  ...parameters.map(({ schema }) => schema),
  ...(request?.media ?? []).flatMap(({ schema }) =>
    schema === undefined ? [] : [schema],
  ),
];
const responseRoots = (value: ExposedContract | SourceOperation) =>
  responses(
    "responses" in value
      ? value.responses
      : [...value.success, ...value.errors],
  );
const sets = (items: readonly string[]) => [...new Set(items)].sort();
const equalSets = (a: readonly string[], b: readonly string[]) =>
  same(sets(a), sets(b));

function prepare(evidence: Evidence) {
  const { snapshots, artifacts, contextDigest } = evidence;
  if (!sha.test(contextDigest)) throw new Error("Missing context evidence");
  const problems = new Problems();
  validateArtifactGraph(artifacts, problems);
  if (problems.any) throw new Error("Invalid finalized graph");
  const graph = new Map<string, Set<string>>();
  const endpoints = new Map<string, ExposedContract>();
  const schemaIds = new Set<string>();
  for (const [resource, { selectedIR, snapshot }] of Object.entries(
    snapshots,
  )) {
    if (snapshot.source.resourceId !== resource)
      throw new Error("Wrong snapshot resource");
    for (const [id, schema] of Object.entries(selectedIR.schemas)) {
      if (schemaIds.has(id)) throw new Error("Duplicate schema");
      schemaIds.add(id);
      for (const child of schemaEdges(schema))
        reverseEdge(graph, ["schema", child], ["schema", id]);
    }
    for (const [id, endpoint] of Object.entries(selectedIR.endpoints)) {
      if (endpoints.has(id)) throw new Error("Duplicate endpoint");
      endpoints.set(id, endpoint);
      for (const child of [
        ...requestRoots(endpoint),
        ...responseRoots(endpoint),
      ])
        reverseEdge(graph, ["schema", child], ["endpoint", id]);
    }
  }
  for (const [id, endpoint] of endpoints) {
    for (const target of endpoint.query.invalidates ?? []) {
      if (endpoints.get(target)?.query.kind !== "query")
        throw new Error("Invalid query edge");
      reverseEdge(graph, ["endpoint", target], ["endpoint", id]);
    }
  }
  for (const file of artifacts) {
    const owners = file.owners.map((owner) => JSON.stringify(owner));
    if (!owners.length || owners.length !== new Set(owners).size)
      throw new Error("Invalid artifact evidence");
    if (
      file.owners.some(([kind, id]) =>
        kind === "endpoint"
          ? !endpoints.has(id)
          : kind === "schema"
            ? !schemaIds.has(id)
            : kind !== "domain" || !/^[a-z][a-z0-9-]{0,62}$/u.test(id),
      )
    )
      throw new Error("Invalid artifact owner");
  }
  artifactEdges(graph, artifacts);
  return {
    graph,
    publicExports: observePublicSurface(artifacts),
    owners: new Map(artifacts.map((file) => [file.path, file.owners])),
  };
}

function invalid() {
  return { classification: "invalid" as const, usablePlan: false as const };
}

/** Compare trusted, verified in-memory views. Does not render, load, authorize or apply. */
export function compareSync(old: Outcome<Evidence>, next: Outcome<Evidence>) {
  if (!old.ok || !next.ok) return invalid();
  try {
    return compareVerified(old.value, next.value);
  } catch {
    return invalid();
  }
}

function compareVerified(old: Evidence, next: Evidence) {
  const before = prepare(old);
  const after = prepare(next);
  const records = new Map<string, { subject: string; change: Change }>();
  const oldSeeds: Seed[] = [];
  const nextSeeds: Seed[] = [];
  const report = (
    boundary: Boundary,
    kind: string,
    subject: string,
    severity: Severity,
  ) => {
    const input = canonicalJson([boundary, kind, subject]);
    const id = sha256(input);
    const previous = records.get(id);
    if (previous && previous.subject !== input)
      throw new Error("Change identity collision");
    if (
      !previous ||
      ranks.indexOf(severity) > ranks.indexOf(previous.change.severity)
    )
      records.set(id, {
        subject: input,
        change: { id, boundary, kind, severity },
      });
  };
  const compareUsage = (
    boundary: "source" | "exposed",
    subject: string,
    a: ExposedContract | SourceOperation,
    b: ExposedContract | SourceOperation,
    oldGraph: SchemaGraph,
    nextGraph: SchemaGraph,
  ) => {
    let changed = false;
    for (const [kind, roots] of [
      ["request", requestRoots],
      ["response", responseRoots],
    ] as const) {
      const result = compareDirection(
        oldGraph,
        nextGraph,
        roots(a),
        roots(b),
        kind,
      );
      if (result === "unchanged") continue;
      // A narrowing response can affect consumer assumptions even if inclusion holds.
      report(
        boundary,
        kind,
        subject,
        kind === "response" && result === "compatible"
          ? "review-required"
          : result,
      );
      changed = true;
    }
    return changed;
  };

  for (const resource of union(old.snapshots, next.snapshots)) {
    const l = own(old.snapshots, resource),
      r = own(next.snapshots, resource);
    const start = records.size;
    const a = l?.snapshot,
      b = r?.snapshot;
    const oldEndpoints = l?.selectedIR.endpoints ?? {};
    const nextEndpoints = r?.selectedIR.endpoints ?? {};
    const seedSource = (operationId: string) => {
      for (const [endpoints, seeds] of [
        [oldEndpoints, oldSeeds],
        [nextEndpoints, nextSeeds],
      ] as const)
        for (const endpoint of Object.values(endpoints))
          if (endpoint.source.operationId === operationId)
            seeds.push(["endpoint", endpoint.id]);
    };
    const seedResource = () => {
      for (const id of Object.keys(oldEndpoints))
        oldSeeds.push(["endpoint", id]);
      for (const id of Object.keys(nextEndpoints))
        nextSeeds.push(["endpoint", id]);
    };
    if (!a || !b) {
      report(
        "source",
        a ? "resource-removed" : "resource-added",
        resource,
        "review-required",
      );
    } else {
      if (
        a.basePath !== b.basePath ||
        !same(a.source.securitySchemes, b.source.securitySchemes)
      ) {
        report(
          "source",
          "resource-wire",
          resource,
          a.basePath !== b.basePath && Object.keys(oldEndpoints).length
            ? "breaking"
            : "review-required",
        );
        seedResource();
      }
      const leftOps = a.source.operations,
        rightOps = b.source.operations;
      const oldUsed = new Set(
        Object.values(oldEndpoints).map(({ source }) => source.operationId),
      );
      const nextUsed = new Set(
        Object.values(nextEndpoints).map(({ source }) => source.operationId),
      );
      const changedSchemas = union(a.schemas, b.schemas).filter(
        (id) => !same(own(a.schemas, id) ?? null, own(b.schemas, id) ?? null),
      );
      const selectedSchemas = new Set([
        ...Object.keys(l.selectedIR.schemas),
        ...Object.keys(r.selectedIR.schemas),
      ]);
      for (const id of changedSchemas) {
        if (!selectedSchemas.has(id)) {
          report("source", "inactive-schema", id, "review-required");
          continue;
        }
        if (own(l.selectedIR.schemas, id)) oldSeeds.push(["schema", id]);
        if (own(r.selectedIR.schemas, id)) nextSeeds.push(["schema", id]);
      }
      for (const id of union(leftOps, rightOps)) {
        const left = own(leftOps, id),
          right = own(rightOps, id);
        if (!left || !right) {
          // Overlaps involving templates or another method on the same path are not proven independent here.
          const independent =
            right &&
            !right.path.includes("{") &&
            !Object.values(leftOps).some(
              ({ path }) => path.includes("{") || path === right.path,
            );
          report(
            "source",
            left ? "operation-removed" : "operation-added",
            id,
            left && oldUsed.has(id)
              ? "breaking"
              : independent &&
                  !nextUsed.has(id) &&
                  !b.blockedOperations.includes(id)
                ? "compatible"
                : "review-required",
          );
          seedSource(id);
          continue;
        }
        const { tags: leftTags, operationId: leftName, ...leftWire } = left;
        const { tags: rightTags, operationId: rightName, ...rightWire } = right;
        if (!equalSets(leftTags, rightTags) || leftName !== rightName)
          report("source", "operation-metadata", id, "metadata-only");
        if (
          !same(leftWire, rightWire) ||
          a.blockedOperations.includes(id) !== b.blockedOperations.includes(id)
        ) {
          report("source", "operation-wire", id, "review-required");
          seedSource(id);
        }
        if (
          changedSchemas.length &&
          compareUsage("source", id, left, right, a.schemas, b.schemas)
        )
          seedSource(id);
      }
      if (
        l.resourcePin.rawDigest !== r.resourcePin.rawDigest &&
        l.resourcePin.sourceDigest === r.resourcePin.sourceDigest
      ) {
        report("source", "unexplained-raw-drift", resource, "review-required");
        seedResource();
      }
      if (
        l.resourcePin.sourceDigest !== r.resourcePin.sourceDigest &&
        records.size === start
      ) {
        report(
          "source",
          "unexplained-source-drift",
          resource,
          "review-required",
        );
        seedResource();
      }
    }
    for (const id of union(oldEndpoints, nextEndpoints)) {
      const left = own(oldEndpoints, id),
        right = own(nextEndpoints, id);
      let changed = true;
      if (!left || !right)
        report(
          "exposed",
          left ? "endpoint-removed" : "endpoint-added",
          id,
          left ? "breaking" : "review-required",
        );
      else {
        changed = compareUsage(
          "exposed",
          id,
          left,
          right,
          l!.selectedIR.schemas,
          r!.selectedIR.schemas,
        );
        if (!same(left, right)) {
          const routeChanged =
            left.execution.mode === "proxy" &&
            right.execution.mode === "proxy" &&
            (left.execution.method !== right.execution.method ||
              left.execution.path !== right.execution.path);
          report(
            "exposed",
            "endpoint-contract",
            id,
            routeChanged || !same(left.source, right.source)
              ? "breaking"
              : "review-required",
          );
          changed = true;
        }
      }
      if (changed && left) oldSeeds.push(["endpoint", id]);
      if (changed && right) nextSeeds.push(["endpoint", id]);
    }
  }

  if (old.contextDigest !== next.contextDigest) {
    report("context", "generation-context", "context", "review-required");
    for (const file of old.artifacts) oldSeeds.push(["artifact", file.path]);
    for (const file of next.artifacts) nextSeeds.push(["artifact", file.path]);
  }
  const deltas = artifactDelta(old.artifacts, next.artifacts);
  for (const delta of deltas) {
    if (!(
      delta.bytesChanged ||
      delta.ownershipChanged ||
      delta.structureChanged
    ))
      continue;
    if (delta.oldDigest) oldSeeds.push(["artifact", delta.path]);
    if (delta.nextDigest) nextSeeds.push(["artifact", delta.path]);
    if (delta.ownershipChanged && delta.oldDigest && delta.nextDigest)
      report("artifact", "ownership", delta.path, "review-required");
    if (delta.structureChanged && delta.oldDigest && delta.nextDigest)
      report("artifact", "dependencies-or-kind", delta.path, "review-required");
    // Export reachability does not explain arbitrary runtime byte changes.
    if (delta.bytesChanged)
      report("artifact", "unexplained-bytes", "artifacts", "review-required");
  }
  const seedExport = (
    entry: ObservedExport,
    side: typeof before,
    seeds: Seed[],
  ) => {
    seeds.push(["artifact", entry.path], ["artifact", entry.originPath]);
    for (const [kind, id] of side.owners.get(entry.originPath) ?? [])
      if (kind !== "domain") seeds.push([kind, id]);
  };
  for (const id of new Set([
    ...before.publicExports.keys(),
    ...after.publicExports.keys(),
  ])) {
    const left = before.publicExports.get(id),
      right = after.publicExports.get(id);
    const removed = left && (!right || (left.space & ~right.space) !== 0);
    if (!left || !right || left.signatureDigest !== right.signatureDigest) {
      report(
        "public",
        removed
          ? "export-removed"
          : !left
            ? "export-added"
            : "export-signature",
        id,
        removed ? "breaking" : "review-required",
      );
      if (left) seedExport(left, before, oldSeeds);
      if (right) seedExport(right, after, nextSeeds);
    }
  }
  const oldImpact = reverseImpact(before.graph, oldSeeds);
  const nextImpact = reverseImpact(after.graph, nextSeeds);
  const impactedArtifacts = sets([
    ...oldImpact.artifacts,
    ...nextImpact.artifacts,
  ]);
  const changes = [...records.values()].map(({ change }) => change);
  return {
    classification:
      ranks[
        changes.reduce(
          (worst, { severity }) => Math.max(worst, ranks.indexOf(severity)),
          0,
        )
      ],
    changes: changes.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    impactedEndpoints: sets([...oldImpact.endpoints, ...nextImpact.endpoints]),
    impactedArtifacts,
    artifacts: deltas,
  };
}
