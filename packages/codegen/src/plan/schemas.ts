import type {
  GenerationInput,
  Outcome,
  Owner,
  PlannedArtifact,
  PlannedSymbol,
  ResolvedPlan,
} from "../internal/contracts.js";
import { sha256 } from "../internal/digest.mjs";
import {
  Problems,
  compare,
  fold,
  sortedSet,
  validateArtifactGraph,
} from "../internal/validation.js";
import type { SchemaBinding } from "../schemas/index.js";
import { canonicalJson } from "./canonical.js";
import { reachableSchemas } from "./graph.js";
import { planGeneration } from "./index.js";

type SchemaPlan = Readonly<{
  plan: ResolvedPlan;
  bindings: readonly SchemaBinding[];
}>;

type Entry = Readonly<{
  symbol: PlannedSymbol;
  binding: SchemaBinding;
  roots: readonly string[];
}>;

/** Plan validators from the same allocated selected types inventory and graph. */
export function planSchemaGeneration(
  input: GenerationInput,
): Outcome<SchemaPlan> {
  const base = planGeneration(input);
  return base.ok ? addSchemaArtifacts(input, base.value) : base;
}

/** Extend an already allocated plan, retaining the service modules and barrel targets. */
export function addSchemaArtifacts(
  input: GenerationInput,
  base: ResolvedPlan,
): Outcome<SchemaPlan> {
  if (base.artifacts.length === 0)
    return { ok: true, value: { plan: base, bindings: [] }, diagnostics: [] };

  const problems = new Problems();
  if (
    Object.values(input.ir.endpoints).some(
      ({ execution }) => execution.mode === "types-only",
    )
  ) {
    problems.report(
      "GEN_SCHEMA_UNSUPPORTED",
      "Types-only endpoints cannot generate runtime validators.",
    );
    return problems.failure();
  }
  const graph = reachableSchemas(
    Object.values(input.ir.endpoints),
    input.ir.schemas,
    problems,
  );
  if (problems.any) return problems.failure();
  const entries = new Map<string, Entry[]>();
  const modelPaths = new Map<string, string>();
  const schemaFiles = new Map<string, string>();
  for (const {
    path: typesPath,
    owner,
    role,
    exportName: name,
  } of base.symbols) {
    if (role !== "model" && role !== "input" && role !== "data") continue;
    const path = `${typesPath.slice(0, typesPath.lastIndexOf("/"))}/schemas.ts`;
    const [kind, id] = owner;
    const exportName = `${name}Schema`;
    let binding: SchemaBinding;
    let roots: readonly string[];
    let schemaRole: PlannedSymbol["role"];
    if (kind === "schema" && role === "model") {
      modelPaths.set(id, path);
      roots = graph.get(id)!.edges;
      binding = { schemaId: id, path, exportName };
      schemaRole = "model-schema";
    } else if (kind === "endpoint") {
      const endpoint = input.ir.endpoints[id];
      const mediaRoots = (media: readonly { schema?: string }[]) =>
        media.flatMap(({ schema }) => (schema === undefined ? [] : [schema]));
      if (role === "input") {
        roots = [
          ...endpoint.parameters.map(({ schema }) => schema),
          ...mediaRoots(endpoint.request?.media ?? []),
        ];
        binding = { inputEndpointId: id, path, exportName };
        schemaRole = "input-schema";
      } else {
        if (endpoint.responseKind === "empty") continue;
        roots = endpoint.success.flatMap(({ media }) => mediaRoots(media));
        binding = { dataEndpointId: id, path, exportName };
        schemaRole = "data-schema";
      }
    } else continue;
    schemaFiles.set(typesPath, path);
    const list = entries.get(path) ?? [];
    list.push({
      symbol: { path, owner, role: schemaRole, exportName },
      binding,
      roots,
    });
    entries.set(path, list);
  }

  const names = new Map<string, Set<string>>();
  for (const { path, exportName } of base.symbols) {
    const target = `${path.slice(0, path.lastIndexOf("/"))}/schemas.ts`;
    if (!entries.has(target)) continue;
    let existing = names.get(target);
    if (!existing) names.set(target, (existing = new Set()));
    existing.add(fold(exportName));
  }
  const artifacts: PlannedArtifact[] = [];
  const bindings: SchemaBinding[] = [];
  const symbols = [...base.symbols];
  for (const [path, list] of [...entries].sort(([a], [b]) => compare(a, b))) {
    const owners = new Map<string, Owner>();
    const pending: string[] = [];
    const exported = names.get(path)!;
    const imports = new Set<string>();
    for (const { symbol, roots } of list) {
      const name = fold(symbol.exportName);
      if (exported.has(name))
        problems.report(
          "GEN_SYMBOL_COLLISION",
          "A schema validator collides with a planned domain export.",
        );
      exported.add(name);
      owners.set(JSON.stringify(symbol.owner), symbol.owner);
      pending.push(...roots);
      symbols.push(symbol);
    }
    const seen = new Set<string>();
    for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
      if (seen.has(id)) continue;
      seen.add(id);
      const modelPath = modelPaths.get(id);
      if (modelPath === undefined) pending.push(...graph.get(id)!.edges);
      else if (modelPath !== path) imports.add(modelPath);
    }
    const dependencies = sortedSet(imports);
    artifacts.push({
      kind: "schemas",
      path,
      dependencies,
      owners: [...owners.entries()]
        .sort(([a], [b]) => compare(a, b))
        .map(([, owner]) => owner),
    });
    bindings.push(...list.map(({ binding }) => ({ ...binding, dependencies })));
  }
  for (const artifact of base.artifacts) {
    if (artifact.kind === "service") {
      const schema = schemaFiles.get(artifact.dependencies[0]);
      if (schema === undefined) {
        problems.report(
          "GEN_SERVICE_PLAN_INVALID",
          "A service has no planned validator module.",
        );
        continue;
      }
      artifacts.push({
        ...artifact,
        dependencies: sortedSet([...artifact.dependencies, schema]),
      });
      continue;
    }
    if (artifact.kind !== "barrel") {
      artifacts.push(artifact);
      continue;
    }
    const dependencies = sortedSet(
      artifact.dependencies.flatMap((target) => {
        const schema = schemaFiles.get(target);
        return schema === undefined ? [target] : [target, schema];
      }),
    );
    artifacts.push({ ...artifact, dependencies });
  }
  validateArtifactGraph(artifacts, problems);
  if (problems.any) return problems.failure();
  artifacts.sort((a, b) => compare(a.path, b.path));
  symbols.sort(
    (a, b) => compare(a.path, b.path) || compare(a.exportName, b.exportName),
  );
  bindings.sort(
    (a, b) => compare(a.path, b.path) || compare(a.exportName, b.exportName),
  );
  const inputDigest = sha256(
    canonicalJson({
      version: 1,
      zod: "4.6.7",
      base: base.inputDigest,
      artifacts,
      symbols,
    }),
  );
  return {
    ok: true,
    value: {
      plan: { planVersion: 1, inputDigest, artifacts, symbols },
      bindings,
    },
    diagnostics: [],
  };
}
