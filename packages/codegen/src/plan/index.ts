import type { ExposedContract } from "@frontspan/core";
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
  safeGeneratedPath,
  sortedSet,
  validateArtifactGraph,
} from "../internal/validation.js";
import {
  InvalidCanonicalInput,
  canonicalJson,
  semanticEndpoint,
  semanticSchema,
} from "./canonical.js";
import {
  cyclicAnonymousSchemas,
  endpointEdges,
  reachableSchemas,
} from "./graph.js";
import {
  endpointName,
  modelName,
  namedSchemaPointer,
  namespaceName,
  pascalEndpoint,
} from "./names.js";

const planVersion = 1;
const namingVersion = 1;
const typescriptVersion = "6.0.3";
const shared = "shared";

const compareOwner = (a: Owner, b: Owner) =>
  compare(a[0], b[0]) || compare(a[1], b[1]);
const compareSymbol = (a: PlannedSymbol, b: PlannedSymbol) =>
  compare(a.path, b.path) ||
  compare(a.exportName, b.exportName) ||
  compareOwner(a.owner, b.owner);

export function planGeneration(input: GenerationInput): Outcome<ResolvedPlan> {
  const { ir, generatedRoot } = input;
  const problems = new Problems();
  if (ir.irVersion !== 1)
    problems.report(
      "GEN_IR_VERSION",
      "Expected selected contract IR version 1.",
    );
  if (!safeGeneratedPath(generatedRoot))
    problems.report(
      "GEN_INVALID_ROOT",
      "Use a portable project-relative generated directory outside reserved paths.",
    );
  if (problems.any) return problems.failure();

  const domains = new Map<string, string>();
  const domainPaths = new Map<string, string>();
  const endpoints: ExposedContract[] = [];
  for (const [id, endpoint] of Object.entries(ir.endpoints).sort(([a], [b]) =>
    compare(a, b),
  )) {
    if (id !== endpoint.id)
      problems.report(
        "GEN_ENDPOINT_ID",
        "A selected endpoint ID disagrees with its IR key.",
      );
    if (!endpointName(endpoint.name))
      problems.report(
        "GEN_ENDPOINT_NAME",
        "Use an unreserved lowerCamelCase endpoint name.",
      );
    const folded = fold(endpoint.domain);
    if (
      domainPaths.has(folded) &&
      domainPaths.get(folded) !== endpoint.domain
    ) {
      problems.report(
        "GEN_PATH_COLLISION",
        "Domain paths collide under portable case folding; use distinct domain slugs.",
      );
    }
    domainPaths.set(folded, endpoint.domain);
    const alias = namespaceName(endpoint.domain);
    if (!alias || folded === shared)
      problems.report(
        "GEN_DOMAIN_NAME",
        "Use an unreserved domain slug with a valid TypeScript namespace.",
      );
    else domains.set(endpoint.domain, alias);
    endpoints.push(endpoint);
  }
  if (problems.any) return problems.failure();

  const reachable = reachableSchemas(endpoints, ir.schemas, problems);
  if (problems.any) return problems.failure();

  const artifacts: PlannedArtifact[] = [];
  const symbols: PlannedSymbol[] = [];
  const models = new Map<string, PlannedSymbol>();
  const imports = new Map<string, Set<PlannedSymbol>>();
  const files = new Map<
    string,
    { owners: Map<string, Owner>; dependencies: Set<string>; roots: string[] }
  >();
  const typesPath = (domain: string) => `${generatedRoot}/${domain}/types.ts`;
  const addOwner = (path: string, owner: Owner) => {
    let file = files.get(path);
    if (!file) {
      file = { owners: new Map(), dependencies: new Set(), roots: [] };
      files.set(path, file);
    }
    file.owners.set(JSON.stringify(owner), owner);
    return file;
  };

  const named = new Set<string>();
  for (const [id, { schema }] of reachable) {
    if (namedSchemaPointer(schema.origin.pointer)) named.add(id);
  }
  const cyclic = cyclicAnonymousSchemas(reachable, named);
  for (const [id, { schema, domains: use, edges }] of reachable) {
    if (!named.has(id) && !cyclic.has(id)) continue;
    const domain = use.size > 1 ? shared : use.values().next().value;
    const exportName = modelName(schema.origin.pointer);
    if (domain === undefined || exportName === undefined) {
      problems.report(
        "GEN_SCHEMA_NAME",
        "A reachable schema has no portable model name; use a distinct schema identity.",
      );
      continue;
    }
    if (domain === shared) domains.set(shared, shared);
    const path = typesPath(domain);
    const owner = ["schema", id] as const;
    const symbol = { owner, role: "model", exportName, path } as const;
    models.set(id, symbol);
    const file = addOwner(path, owner);
    for (const edge of edges) file.roots.push(edge);
    symbols.push(symbol);
  }
  if (problems.any) return problems.failure();

  for (const endpoint of endpoints) {
    const path = typesPath(endpoint.domain);
    const owner = ["endpoint", endpoint.id] as const;
    const base = pascalEndpoint(endpoint.name);
    const file = addOwner(path, owner);
    for (const edge of endpointEdges(endpoint)) file.roots.push(edge);
    symbols.push({ owner, role: "input", exportName: `${base}Input`, path });
    symbols.push({ owner, role: "data", exportName: `${base}Data`, path });
  }
  for (const [path, { owners, dependencies, roots }] of files) {
    const visited = new Set<string>();
    const local = new Set<PlannedSymbol>();
    // Traverse anonymous shapes until a named binding is needed; do not add
    // transitive imports for a referenced model's own declarations.
    for (let id = roots.pop(); id !== undefined; id = roots.pop()) {
      if (visited.has(id)) continue;
      visited.add(id);
      const target = models.get(id);
      if (target === undefined) {
        for (const edge of reachable.get(id)!.edges) roots.push(edge);
      } else if (path !== target.path) {
        dependencies.add(target.path);
        local.add(target);
      }
    }
    if (local.size > 0) imports.set(path, local);
    artifacts.push({
      path,
      kind: "types",
      owners: [...owners.values()].sort(compareOwner),
      dependencies: sortedSet(dependencies),
    });
  }

  const rootOwners: Owner[] = [];
  const rootDependencies: string[] = [];
  const rootBarrel = `${generatedRoot}/index.ts`;
  for (const [domain, exportName] of [...domains].sort(([a], [b]) =>
    compare(a, b),
  )) {
    const path = `${generatedRoot}/${domain}/index.ts`;
    const owner = ["domain", domain] as const;
    artifacts.push({
      path,
      kind: "barrel",
      owners: [owner],
      dependencies: [typesPath(domain)],
    });
    symbols.push({ owner, role: "namespace", exportName, path: rootBarrel });
    rootOwners.push(owner);
    rootDependencies.push(path);
  }
  if (rootOwners.length > 0)
    artifacts.push({
      path: rootBarrel,
      kind: "barrel",
      owners: rootOwners,
      dependencies: sortedSet(rootDependencies),
    });
  artifacts.sort((a, b) => compare(a.path, b.path));
  symbols.sort(compareSymbol);

  validateArtifactGraph(artifacts, problems);
  validateSymbols(artifacts, symbols, imports, problems);
  if (problems.any) return problems.failure();

  try {
    const inputDigest = sha256(
      canonicalJson({
        planVersion,
        namingVersion,
        typescriptVersion,
        generatedRoot,
        irVersion: ir.irVersion,
        endpoints: endpoints.map(semanticEndpoint),
        schemas: Object.fromEntries(
          [...reachable].map(([id, { schema }]) => [
            id,
            semanticSchema(schema),
          ]),
        ),
        artifacts,
        symbols,
      }),
    );
    return {
      ok: true,
      value: { planVersion, inputDigest, artifacts, symbols },
      diagnostics: [],
    };
  } catch (error) {
    if (!(error instanceof InvalidCanonicalInput)) throw error;
    problems.report(
      "GEN_INVALID_INPUT",
      "The selected generation input cannot be encoded as canonical JSON.",
    );
    return problems.failure();
  }
}

function validateSymbols(
  artifacts: readonly PlannedArtifact[],
  symbols: readonly PlannedSymbol[],
  imports: ReadonlyMap<string, Set<PlannedSymbol>>,
  problems: Problems,
) {
  const paths = new Map(artifacts.map((artifact) => [artifact.path, artifact]));
  const scopes = new Map<string, Set<string>>();
  for (const { exportName, path, role } of symbols) {
    if (paths.get(path)?.kind !== (role === "namespace" ? "barrel" : "types")) {
      problems.report(
        "GEN_IMPORT_TARGET",
        "A generated symbol has no defining artifact of the expected kind.",
      );
    }
    let names = scopes.get(path);
    if (!names) scopes.set(path, (names = new Set()));
    if (names.has(fold(exportName))) {
      problems.report(
        "GEN_SYMBOL_COLLISION",
        "Generated symbols collide in one module; use distinct endpoint, schema, or domain names.",
      );
    }
    names.add(fold(exportName));
  }
  for (const [path, targets] of imports) {
    const names = scopes.get(path)!;
    for (const { exportName } of targets) {
      const name = fold(exportName);
      if (names.has(name))
        problems.report(
          "GEN_IMPORT_COLLISION",
          "A direct model import collides with another binding; use distinct model names.",
        );
      names.add(name);
    }
  }
}
