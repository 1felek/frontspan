import type {
  ContractIR,
  ExposedContract,
  Response,
  SourceContract,
  SourceOperation,
} from "@frontspan/core";
import type { Artifact, Outcome } from "../internal/contracts.js";
import { sha256 } from "../internal/digest.mjs";
import { Problems, validateArtifactGraph } from "../internal/validation.js";
import { canonicalJson } from "../plan/canonical.js";
import { schemaEdges } from "../plan/graph.js";
import { namespaceName, pascalEndpoint } from "../plan/names.js";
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
type Severity = Exclude<Classification, "invalid">;
type Boundary = "source" | "exposed" | "public" | "artifact" | "context";
type Change = Readonly<{
  id: string;
  boundary: Boundary;
  kind: string;
  severity: Severity;
}>;
// Internal comparison inputs are supplied by verified snapshot/replay, not the writer.
type Patch = `3.0.${0 | 1 | 2 | 3 | 4}`;
type PrivateSide = Readonly<{
  snapshot: {
    format: "oas30-private/1";
    dialect: Patch;
    source: SourceContract;
    schemas: ContractIR["schemas"];
    blockedOperations: string[];
  };
  selectedIR: ContractIR;
  artifacts: readonly Artifact[];
  resourcePin: {
    rawDigest: string;
    sourceDigest: string;
    snapshotDigest: string;
  };
  bindingDigest: string;
  contextDigest: string;
  generationDigest: string;
}>;
type LocaleProof = Readonly<{
  baseline: ReturnType<typeof proofRole>;
  candidate: ReturnType<typeof proofRole>;
  operationId: string;
  endpointId: string;
  parameterIndex: number;
  artifactPath: string;
  exportIds: readonly string[];
}>;
type Evidence<T = VerifiedSnapshot> = Readonly<{
  snapshots: Readonly<Record<string, T>>;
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

type View = Evidence<VerifiedSnapshot | PrivateSide>;

function prepare(evidence: View) {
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
    for (const side of [old.value, next.value])
      for (const { snapshot } of Object.values(side.snapshots))
        if (snapshot.source.version !== "2.0" || !("basePath" in snapshot))
          return invalid();
    return compareVerified(old.value, next.value).result;
  } catch {
    return invalid();
  }
}

function privateView(side: PrivateSide): Evidence<PrivateSide> {
  const {
    snapshot,
    selectedIR,
    resourcePin,
    artifacts,
    contextDigest,
    generationDigest,
  } = side;
  const { source, dialect } = snapshot;
  if (
    snapshot.format !== "oas30-private/1" ||
    "basePath" in snapshot ||
    typeof dialect !== "string" ||
    !/^3\.0\.[0-4]$/u.test(dialect) ||
    source.version !== dialect ||
    selectedIR.irVersion !== 1 ||
    own(selectedIR.sources, source.resourceId)?.version !== dialect ||
    source.documentDigest !== resourcePin.rawDigest ||
    ![
      resourcePin.rawDigest,
      resourcePin.sourceDigest,
      resourcePin.snapshotDigest,
      side.bindingDigest,
      contextDigest,
      generationDigest,
    ].every((value) => typeof value === "string" && sha.test(value))
  )
    throw new Error("Invalid private replay");
  return { snapshots: { [source.resourceId]: side }, artifacts, contextDigest };
}

/** Only the private codec verifies role pins, replans and supplies counterfactual evidence. */
export function comparePrivateReplay(
  old: PrivateSide,
  next: PrivateSide,
  proof?: LocaleProof,
) {
  try {
    const a = privateView(old),
      b = privateView(next);
    if (
      old.snapshot.dialect !== next.snapshot.dialect ||
      old.snapshot.source.resourceId !== next.snapshot.source.resourceId ||
      old.snapshot.source.id !== next.snapshot.source.id ||
      old.contextDigest !== next.contextDigest
    )
      return invalid();
    const { result, oldImpact, newImpact } = compareVerified(a, b, {
      old,
      next,
      proof,
    });
    return { ...result, oldImpact, newImpact };
  } catch {
    return invalid();
  }
}

type Usage = ExposedContract | SourceOperation;

// Follow only pure aliases. Adjacent constraints would invalidate a concrete witness.
function shape(graph: SchemaGraph, root: string) {
  const seen = new Set<string>();
  let id = root;
  while (!seen.has(id)) {
    seen.add(id);
    const { id: key, origin, ...node } = graph[id];
    if (key !== id || !origin.documentId)
      throw new Error("Wrong schema identity");
    if (!node.ref) return node;
    if (!same(node, { ref: node.ref })) return undefined;
    id = node.ref;
  }
  return undefined;
}

const plainString = (graph: SchemaGraph, id: string) =>
  same(shape(graph, id) ?? null, { types: ["string"] });

function localeAddition(
  a: Usage,
  b: Usage,
  before: SchemaGraph,
  after: SchemaGraph,
) {
  const [path] = a.parameters;
  const index = b.parameters.findIndex(
    (p) => p.in === "query" && p.name === "locale",
  );
  const added = b.parameters[index];
  if (
    a.request ||
    b.request ||
    a.parameters.length !== 1 ||
    !added ||
    path.in !== "path" ||
    path.name !== "itemId" ||
    !path.required ||
    path.style !== "simple" ||
    path.explode ||
    path.allowReserved ||
    !same(
      a.parameters,
      b.parameters.filter((_, i) => i !== index),
    ) ||
    !plainString(before, path.schema) ||
    !plainString(after, path.schema) ||
    added.style !== "form" ||
    added.explode !== true ||
    added.allowReserved !== false ||
    !plainString(after, added.schema)
  )
    return undefined;
  return { added, index };
}

// { id: "x", state: "archived" } must be constructible, not merely reachable.
function itemStates(value: Usage, graph: SchemaGraph) {
  const success =
    "responses" in value
      ? value.responses.filter((r) => /^2/u.test(r.status))
      : value.success;
  const body = success[0]?.media[0]?.schema;
  if (
    success.length !== 1 ||
    !body ||
    success[0].media.length !== 1 ||
    success[0].media[0].contentType !== "application/json" ||
    Object.keys(success[0].headers).length
  )
    return;
  const item = shape(graph, body);
  if (!item) return;
  const { properties, required, additionalProperties, ...rest } = item;
  if (
    !properties ||
    !required ||
    !equalSets(required, ["id", "state"]) ||
    !same(Object.keys(properties).sort(), ["id", "state"]) ||
    typeof additionalProperties === "string" ||
    !same(rest, { types: ["object"] }) ||
    !plainString(graph, properties.id)
  )
    return;
  const state = shape(graph, properties.state);
  if (
    !state?.enum ||
    !same(state, { types: ["string"], enum: state.enum }) ||
    !state.enum.every((x) => typeof x === "string")
  )
    return;
  return state.enum;
}

function widenedState(
  a: Usage,
  b: Usage,
  before: SchemaGraph,
  after: SchemaGraph,
) {
  const responsesOf = (value: Usage) =>
    "responses" in value ? value.responses : value.success;
  if (!same(responsesOf(a), responsesOf(b))) return false;
  const left = itemStates(a, before),
    right = itemStates(b, after);
  if (!left || !right) return false;
  const nextStates = new Set(right);
  return (
    nextStates.size > new Set(left).size && left.every((x) => nextStates.has(x))
  );
}

function proofRole(side: PrivateSide) {
  const { bindingDigest, contextDigest, generationDigest, resourcePin } = side;
  return {
    bindingDigest,
    contextDigest,
    generationDigest,
    snapshotDigest: resourcePin.snapshotDigest,
  };
}

// Reconstruct the only permitted delta rather than accepting a verdict or a list
// of findings to ignore. The codec separately attests generation and old uses.
function verifyLocale(
  old: PrivateSide,
  next: PrivateSide,
  proof: LocaleProof,
  before: Map<string, ObservedExport>,
  after: Map<string, ObservedExport>,
  deltas: ReturnType<typeof artifactDelta>,
) {
  const a = old.snapshot,
    b = next.snapshot;
  const resource = a.source.resourceId;
  const operationId = JSON.stringify([
    resource,
    "GET",
    "/catalog/items/{itemId}",
  ]);
  const left = a.source.operations[operationId],
    right = b.source.operations[operationId];
  const endpoint = old.selectedIR.endpoints[proof.endpointId];
  const addition = localeAddition(left, right, a.schemas, b.schemas);
  if (
    !addition ||
    addition.added.required !== false ||
    endpoint.source.operationId !== operationId ||
    !same(endpoint.parameters, left.parameters) ||
    endpoint.execution.mode !== "types-only" ||
    endpoint.query.kind !== "none" ||
    old.generationDigest === next.generationDigest ||
    old.resourcePin.snapshotDigest === next.resourcePin.snapshotDigest ||
    old.resourcePin.sourceDigest === next.resourcePin.sourceDigest ||
    old.resourcePin.rawDigest === next.resourcePin.rawDigest
  )
    throw new Error("Unbound optional input");

  const { added, index } = addition;
  const schema = b.schemas[added.schema];
  const withLocale = (source: SourceContract) => ({
    ...source,
    documentDigest: b.source.documentDigest,
    operations: {
      ...source.operations,
      [operationId]: {
        ...source.operations[operationId],
        parameters: right.parameters,
      },
    },
  });
  const ir = old.selectedIR;
  if (
    added.origin.resourceId !== resource ||
    added.origin.sourceVersion !== b.dialect ||
    added.origin.documentId !== right.origin.documentId ||
    added.schema !==
      JSON.stringify([
        resource,
        added.origin.documentId,
        `${added.origin.pointer}/schema`,
      ]) ||
    own(a.schemas, added.schema) ||
    !same(schema, {
      id: added.schema,
      types: ["string"],
      origin: { ...added.origin, pointer: `${added.origin.pointer}/schema` },
    }) ||
    !same(withLocale(a.source), b.source) ||
    !same({ ...a.schemas, [added.schema]: schema }, b.schemas) ||
    !same(a.blockedOperations, b.blockedOperations) ||
    !same(
      {
        ...ir,
        sources: { [resource]: withLocale(ir.sources[resource]) },
        schemas: { ...ir.schemas, [added.schema]: schema },
        endpoints: {
          ...ir.endpoints,
          [endpoint.id]: { ...endpoint, parameters: right.parameters },
        },
      },
      next.selectedIR,
    )
  )
    throw new Error("Unexplained contract delta");

  const file = old.artifacts.find(
    (f) =>
      f.kind === "types" &&
      f.owners.some(([kind, id]) => kind === "endpoint" && id === endpoint.id),
  );
  const suffix = `/${endpoint.domain}/types.ts`;
  if (!file || !file.path.endsWith(suffix))
    throw new Error("Missing input module");
  const root = file.path.slice(0, -suffix.length);
  const domainBarrel = `${root}/${endpoint.domain}/index.ts`,
    rootBarrel = `${root}/index.ts`;
  const base = pascalEndpoint(endpoint.name);
  const pathOnly = `export type ${base}Input = {\n  path: {\n    itemId: string;\n  };\n`;
  const updated = file.content.replace(
    pathOnly + "};\n",
    pathOnly + "  query?: {\n    locale?: string;\n  };\n};\n",
  );
  const candidate = next.artifacts.find((f) => f.path === file.path);
  if (
    updated === file.content ||
    updated !== candidate?.content ||
    deltas.some(
      (d) =>
        d.ownershipChanged ||
        d.structureChanged ||
        (d.bytesChanged && d.path !== file.path),
    )
  )
    throw new Error("Unexplained generated delta");

  // Signatures fingerprint the whole origin module. The exact insertion above
  // explains Data's changed fingerprint without changing its declaration.
  const namespace = namespaceName(endpoint.domain);
  const exportIds = ["Input", "Data"]
    .flatMap((role) => [
      JSON.stringify([domainBarrel, base + role]),
      JSON.stringify([rootBarrel, `${namespace}.${base}${role}`]),
    ])
    .sort();
  const changed = [...before.keys()]
    .filter(
      (id) =>
        before.get(id)?.signatureDigest !== after.get(id)?.signatureDigest,
    )
    .sort();
  if (
    before.size !== after.size ||
    !same(changed, exportIds) ||
    exportIds.some((id) => {
      const l = before.get(id),
        r = after.get(id);
      return (
        l?.originPath !== file.path ||
        r?.originPath !== file.path ||
        l.space !== 1 ||
        r.space !== 1
      );
    })
  )
    throw new Error("Unexplained public delta");
  const expected = {
    baseline: proofRole(old),
    candidate: proofRole(next),
    operationId,
    endpointId: endpoint.id,
    parameterIndex: index,
    artifactPath: file.path,
    exportIds,
  };
  if (
    Reflect.ownKeys(proof).length !== Object.keys(expected).length ||
    !same(proof, expected)
  )
    throw new Error("Invalid proof bindings");
  return {
    ...expected,
    impact: {
      endpoints: [endpoint.id],
      artifacts: [file.path, domainBarrel, rootBarrel].sort(),
    },
  };
}

function compareVerified(
  old: View,
  next: View,
  replay?: {
    old: PrivateSide;
    next: PrivateSide;
    proof: LocaleProof | undefined;
  },
) {
  const before = prepare(old);
  const after = prepare(next);
  const deltas = artifactDelta(old.artifacts, next.artifacts);
  const locale =
    replay?.proof === undefined
      ? undefined
      : verifyLocale(
          replay.old,
          replay.next,
          replay.proof,
          before.publicExports,
          after.publicExports,
          deltas,
        );
  const covered = (boundary: Boundary, subject: string) =>
    locale !== undefined &&
    (boundary === "source"
      ? locale.operationId === subject
      : boundary === "exposed" && locale.endpointId === subject);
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
      let result = compareDirection(
        oldGraph,
        nextGraph,
        roots(a),
        roots(b),
        kind,
      );
      if (replay && result === "review-required") {
        if (kind === "response" && widenedState(a, b, oldGraph, nextGraph))
          result = "breaking";
        if (kind === "request") {
          // A formerly valid path-only call now lacks a required query group.
          if (
            localeAddition(a, b, oldGraph, nextGraph)?.added.required === true
          )
            result = "breaking";
          else if (covered(boundary, subject)) result = "compatible";
        }
      }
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
      const pathChanged =
        "basePath" in a && "basePath" in b && a.basePath !== b.basePath;
      if (
        pathChanged ||
        !same(a.source.securitySchemes, b.source.securitySchemes)
      ) {
        report(
          "source",
          "resource-wire",
          resource,
          pathChanged && Object.keys(oldEndpoints).length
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
          report(
            "source",
            "operation-wire",
            id,
            covered("source", id) ? "compatible" : "review-required",
          );
          seedSource(id);
        }
        if (
          (changedSchemas.length ||
            (replay && !same(left.parameters, right.parameters))) &&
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
              : covered("exposed", id)
                ? "compatible"
                : "review-required",
          );
          changed = true;
        }
      }
      if (changed && left) oldSeeds.push(["endpoint", id]);
      if (changed && right) nextSeeds.push(["endpoint", id]);
    }
  }

  if (
    replay &&
    replay.old.generationDigest !== replay.next.generationDigest &&
    ![...records.values()].some(({ change }) => change.boundary === "exposed")
  ) {
    report(
      "context",
      "unexplained-generation-drift",
      "generation",
      "review-required",
    );
    for (const file of old.artifacts) oldSeeds.push(["artifact", file.path]);
    for (const file of next.artifacts) nextSeeds.push(["artifact", file.path]);
  }
  if (old.contextDigest !== next.contextDigest) {
    report("context", "generation-context", "context", "review-required");
    for (const file of old.artifacts) oldSeeds.push(["artifact", file.path]);
    for (const file of next.artifacts) nextSeeds.push(["artifact", file.path]);
  }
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
    if (delta.bytesChanged) {
      if (locale?.artifactPath === delta.path)
        report("artifact", "optional-input", delta.path, "compatible");
      else
        report("artifact", "unexplained-bytes", "artifacts", "review-required");
    }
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
        removed
          ? "breaking"
          : locale?.exportIds.includes(id)
            ? "compatible"
            : "review-required",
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
  const result = {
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
  const sorted = (impact: typeof oldImpact) => ({
    endpoints: [...impact.endpoints].sort(),
    artifacts: [...impact.artifacts].sort(),
  });
  const impacts = {
    oldImpact: sorted(oldImpact),
    newImpact: sorted(nextImpact),
  };
  if (
    locale &&
    (!same(locale.impact, impacts.oldImpact) ||
      !same(locale.impact, impacts.newImpact))
  )
    throw new Error("Unexplained impact");
  return { result, ...impacts };
}
