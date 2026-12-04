// Read-only view of a resolved plan for the type and barrel emitters. The
// planner owns allocation; these checks only refuse to render a plan whose
// inventory is inconsistent with itself or with the selected IR.
import type { ContractIR, SchemaNode } from "@frontspan/core";
import type {
  GenerationInput,
  Owner,
  PlannedArtifact,
  PlannedSymbol,
  ResolvedPlan,
} from "../internal/contracts.js";
import type { Finding, Report } from "./diagnostics.js";
import { compare, isExportName, isModulePath } from "./syntax.js";

export type PlanIndex = Readonly<{
  ir: Readonly<ContractIR>;
  selectedSchemaIds: ReadonlySet<string>;
  artifacts: ReadonlyMap<string, PlannedArtifact>;
  /** Symbols per defining artifact path, sorted by export name. */
  symbolsByPath: ReadonlyMap<string, readonly PlannedSymbol[]>;
  models: ReadonlyMap<string, PlannedSymbol>;
  inputs: ReadonlyMap<string, PlannedSymbol>;
  data: ReadonlyMap<string, PlannedSymbol>;
}>;

const roleOwner = {
  model: "schema",
  input: "endpoint",
  data: "endpoint",
  namespace: "domain",
  "model-schema": "schema",
  "input-schema": "endpoint",
  "data-schema": "endpoint",
  service: "endpoint",
  "query-scope": "domain",
  "query-scope-internal": "domain",
  "query-key": "endpoint",
  "query-options": "endpoint",
  "query-hook": "endpoint",
  "query-fetch": "endpoint",
  "mutation-options": "endpoint",
  "mutation-hook": "endpoint",
} as const;

const roleArtifact = {
  model: "types",
  input: "types",
  data: "types",
  namespace: "barrel",
  "model-schema": "schemas",
  "input-schema": "schemas",
  "data-schema": "schemas",
  service: "service",
  "query-scope": "query-scope",
  "query-scope-internal": "query-scope",
  "query-key": "queries",
  "query-options": "queries",
  "query-hook": "queries",
  "query-fetch": "queries",
  "mutation-options": "mutations",
  "mutation-hook": "mutations",
} satisfies Record<PlannedSymbol["role"], PlannedArtifact["kind"]>;

function isOwner(owner: unknown): owner is Owner {
  return (
    Array.isArray(owner) &&
    owner.length === 2 &&
    (owner[0] === "endpoint" ||
      owner[0] === "schema" ||
      owner[0] === "domain") &&
    typeof owner[1] === "string" &&
    owner[1] !== ""
  );
}

export function sameOwner(a: Owner, b: Owner): boolean {
  return a[0] === b[0] && a[1] === b[1];
}

/** Schema IDs directly referenced by a schema node, in no particular order. */
export function schemaEdges(node: Readonly<SchemaNode>): string[] {
  const edges = [
    ...Object.values(node.properties ?? {}),
    ...Object.values(node.discriminator?.mapping ?? {}),
    ...(node.prefixItems ?? []),
    ...(node.allOf ?? []),
    ...(node.anyOf ?? []),
    ...(node.oneOf ?? []),
  ];
  if (node.ref !== undefined) edges.push(node.ref);
  if (node.items !== undefined) edges.push(node.items);
  if (typeof node.additionalProperties === "string")
    edges.push(node.additionalProperties);
  return edges;
}

/** The selected schema closure: every schema reachable from an exposed endpoint. */
function selectedClosure(ir: Readonly<ContractIR>): Set<string> {
  const pending: string[] = [];
  for (const endpoint of Object.values(ir.endpoints)) {
    for (const parameter of endpoint.parameters) pending.push(parameter.schema);
    for (const media of endpoint.request?.media ?? [])
      if (media.schema !== undefined) pending.push(media.schema);
    for (const response of [...endpoint.success, ...endpoint.errors]) {
      for (const media of response.media)
        if (media.schema !== undefined) pending.push(media.schema);
      pending.push(...Object.values(response.headers));
    }
  }
  const reached = new Set<string>();
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    if (reached.has(id) || !Object.hasOwn(ir.schemas, id)) continue;
    reached.add(id);
    pending.push(...schemaEdges(ir.schemas[id]!));
  }
  return reached;
}

export function indexPlan(
  input: GenerationInput,
  plan: ResolvedPlan,
  report: Report,
): PlanIndex | undefined {
  const { ir } = input;
  let failed = false;
  const reject = (finding: Finding) => {
    failed = true;
    report(finding);
  };
  const fail = (message: string) =>
    reject({ code: "GEN_PLAN_INVALID", message });
  if (plan.planVersion !== 1) {
    fail("The resolved plan version is not supported by this emitter.");
    return;
  }

  const artifacts = new Map<string, PlannedArtifact>();
  for (const artifact of plan.artifacts) {
    if (!isModulePath(artifact.path)) {
      fail("A planned artifact path is not a relative TypeScript module path.");
      continue;
    }
    if (artifacts.has(artifact.path)) {
      fail("Two planned artifacts share a path.");
      continue;
    }
    if (
      ![
        "types",
        "barrel",
        "schemas",
        "service",
        "queries",
        "mutations",
        "query-scope",
      ].includes(artifact.kind)
    ) {
      fail(
        "A planned artifact kind is not supported by this emitter inventory.",
      );
      continue;
    }
    if (!artifact.owners.every(isOwner))
      fail("A planned artifact has a malformed owner.");
    artifacts.set(artifact.path, artifact);
  }
  for (const artifact of artifacts.values()) {
    const seen = new Set<string>();
    for (const dependency of artifact.dependencies) {
      if (dependency === artifact.path || !artifacts.has(dependency))
        fail("A planned artifact dependency is not another planned artifact.");
      if (seen.has(dependency))
        fail("A planned artifact lists a dependency twice.");
      seen.add(dependency);
    }
  }

  const closure = selectedClosure(ir);
  const symbolsByPath = new Map<string, PlannedSymbol[]>();
  const models = new Map<string, PlannedSymbol>();
  const inputs = new Map<string, PlannedSymbol>();
  const data = new Map<string, PlannedSymbol>();
  for (const symbol of plan.symbols) {
    const { owner, role, exportName, path } = symbol;
    if (!isOwner(owner) || !Object.hasOwn(roleOwner, role)) {
      fail("A planned symbol has a malformed owner or role.");
      continue;
    }
    const [ownerKind, ownerId] = owner;
    const ids =
      ownerKind === "schema"
        ? { schemaId: ownerId }
        : ownerKind === "endpoint"
          ? { endpointId: ownerId }
          : {};
    if (roleOwner[role] !== ownerKind) {
      reject({
        code: "GEN_PLAN_INVALID",
        message: "A planned symbol role does not match its owner kind.",
        ...ids,
      });
      continue;
    }
    if (!isExportName(exportName)) {
      reject({
        code: "GEN_PLAN_INVALID",
        message: "A planned export name is not a safe TypeScript identifier.",
        ...ids,
      });
      continue;
    }
    const artifact = artifacts.get(path);
    if (artifact === undefined || artifact.kind !== roleArtifact[role]) {
      reject({
        code: "GEN_PLAN_INVALID",
        message:
          "A planned symbol is not defined in a planned artifact of the matching kind.",
        ...ids,
      });
      continue;
    }
    if (ownerKind === "schema") {
      if (!Object.hasOwn(ir.schemas, ownerId)) {
        reject({
          code: "GEN_PLAN_OWNER_UNKNOWN",
          message: "A planned model does not identify a selected schema.",
          schemaId: ownerId,
        });
        continue;
      }
      if (!closure.has(ownerId)) {
        reject({
          code: "GEN_PLAN_UNREACHABLE_SCHEMA",
          message:
            "A planned model is outside the selected endpoint schema closure.",
          schemaId: ownerId,
        });
        continue;
      }
    }
    if (ownerKind === "endpoint" && !Object.hasOwn(ir.endpoints, ownerId)) {
      reject({
        code: "GEN_PLAN_OWNER_UNKNOWN",
        message:
          "A planned endpoint symbol does not identify a selected endpoint.",
        endpointId: ownerId,
      });
      continue;
    }
    const registry =
      role === "model"
        ? models
        : role === "input"
          ? inputs
          : role === "data"
            ? data
            : undefined;
    if (registry !== undefined) {
      if (registry.has(ownerId)) {
        reject({
          code: "GEN_PLAN_INVALID",
          message:
            "An owner has more than one planned symbol for the same role.",
          ...ids,
        });
        continue;
      }
      registry.set(ownerId, symbol);
    }
    const list = symbolsByPath.get(path) ?? [];
    list.push(symbol);
    symbolsByPath.set(path, list);
  }
  for (const [path, list] of symbolsByPath) {
    list.sort((a, b) => compare(a.exportName, b.exportName));
    for (let i = 1; i < list.length; i++) {
      if (list[i]!.exportName === list[i - 1]!.exportName) {
        reject({
          code: "GEN_PLAN_NAME_CONFLICT",
          message: "Two planned symbols in one artifact share an export name.",
        });
      }
    }
    symbolsByPath.set(path, list);
  }
  if (failed) return;
  return {
    ir,
    selectedSchemaIds: closure,
    artifacts,
    symbolsByPath,
    models,
    inputs,
    data,
  };
}
