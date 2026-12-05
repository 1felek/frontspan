import { finalizeArtifacts } from "../artifacts/index.js";
import type {
  Artifact,
  GenerationInput,
  Outcome,
  PlannedArtifact,
  PlannedSymbol,
  ResolvedPlan,
  TextDraft,
} from "../internal/contracts.js";
import { sha256 } from "../internal/digest.mjs";
import {
  compare,
  fold,
  Problems,
  sortedSet,
  validateArtifactGraph,
} from "../internal/validation.js";
import { canonicalJson } from "../plan/canonical.js";
import { planDirectServices } from "../plan/index.js";
import { pascalEndpoint } from "../plan/names.js";
import { addSchemaArtifacts } from "../plan/schemas.js";
import { emitSchemaArtifacts } from "../schemas/index.js";
import type { DirectServiceAuthority } from "../services/admission.js";
import { renderDirectServices } from "../services/index.js";
import { emitTypeArtifacts } from "../types/index.js";
import {
  generatedHeader,
  moduleSpecifier,
  stringLiteral,
} from "../types/syntax.js";
import { scopeSource } from "./scope.js";

export type QuerySelection = Readonly<{
  endpointId: string;
  /** Affirmative, trusted nonsecret field admission; never inferred from IR. */
  keySafeParameters?: readonly string[];
}>;

type Helper = {
  endpointId: string;
  symbols: PlannedSymbol[];
  service: PlannedSymbol;
  input: PlannedSymbol;
  schema: PlannedSymbol;
  fields: readonly string[];
  pathLength: number;
  invalidates: readonly string[];
};

function renderHelpers(
  path: string,
  scopePath: string,
  helpers: readonly Helper[],
  query: boolean,
): TextDraft {
  const scopeSpec = stringLiteral(moduleSpecifier(path, scopePath));
  const library = query
    ? "queryOptions, useQuery"
    : "mutationOptions, useMutation";
  const utility = query
    ? "captureKey, queryScope"
    : "invalidateSuccess, queryScope";
  const sections = helpers.map(
    (
      {
        symbols,
        service,
        input,
        schema,
        endpointId,
        fields,
        pathLength,
        invalidates,
      },
      i,
    ) => {
      const binder = `_bind${i}`;
      const type = `_Input${i}`;
      const validator = `_schema${i}`;
      const imports = [
        `import { ${service.exportName} as ${binder} } from ${stringLiteral(moduleSpecifier(path, service.path))};`,
        `import type { ${input.exportName} as ${type} } from ${stringLiteral(moduleSpecifier(path, input.path))};`,
        ...(query
          ? [
              `import { ${schema.exportName} as ${validator} } from ${stringLiteral(moduleSpecifier(path, schema.path))};`,
            ]
          : []),
      ];
      const [first, second, third, fourth] = symbols.map(
        ({ exportName }) => exportName,
      );
      const capture = `captureKey(state, ${stringLiteral(endpointId)}, input, ${JSON.stringify(fields)}, ${pathLength}, (value): value is ${type} => ${validator}.safeParse(value).success)`;
      const bind = `${binder}({ origin: state.origin }, state.fetchImpl)`;
      const body = query
        ? `export function ${first}(scope: QueryScope, input: ${type}) {
  const state = queryScope(scope);
  return ${capture}.key;
}
export function ${second}(scope: QueryScope, input: ${type}) {
  const state = queryScope(scope);
  const snapshot = ${capture};
  const call = ${bind};
  return Object.freeze(queryOptions({
    queryKey: snapshot.key,
    queryFn: ({ signal, client }) => { queryScope(scope, client); return call(snapshot.input, { signal }); },
    retry: false,
    staleTime: 0,
    gcTime: 300_000,
  }));
}
export function ${third}(scope: QueryScope, input: ${type}) {
  return useQuery(${second}(scope, input), queryScope(scope).client);
}
export function ${fourth}(scope: QueryScope, input: ${type}) {
  return queryScope(scope).client.fetchQuery(${second}(scope, input));
}`
        : `export function ${first}(scope: QueryScope) {
  const state = queryScope(scope);
  const call = ${bind};
  return Object.freeze(mutationOptions({
    retry: false,
    networkMode: "always",
    mutationFn: (input: ${type}, { client }) => { queryScope(scope, client); return call(input); },
    onSuccess: (_data, _input, _result, { client }) => invalidateSuccess(scope, client, ${JSON.stringify(invalidates)}),
  }));
}
export function ${second}(scope: QueryScope) {
  return useMutation(${first}(scope), queryScope(scope).client);
}`;
      return { imports, body };
    },
  );
  return {
    path,
    content: [
      generatedHeader,
      `import { ${library} } from "@tanstack/react-query";`,
      `import { ${utility}, type QueryScope } from ${scopeSpec};`,
      ...sections.flatMap(({ imports }) => imports),
      "",
      ...sections.map(({ body }) => body + "\n"),
      "",
    ].join("\n"),
  };
}

function planHelpers(
  input: GenerationInput,
  base: ResolvedPlan,
  selections: readonly QuerySelection[],
  authority: DirectServiceAuthority,
): Outcome<{ plan: ResolvedPlan; drafts: readonly TextDraft[] }> {
  const problems = new Problems();
  const fail = () =>
    problems.report(
      "GEN_QUERY_UNSUPPORTED",
      "A selected helper lacks complete approved key fields, a supported validated service, or eligible explicit invalidation targets.",
    );
  const ids = new Set(selections.map(({ endpointId }) => endpointId));
  if (ids.size !== selections.length) fail();
  const scopePath = `${input.generatedRoot}/query-scope.ts`;
  const rootPath = `${input.generatedRoot}/index.ts`;
  const owner = ["domain", "query-scope"] as const;
  const modules = new Map<string, Helper[]>();
  const allocated = new Map<
    string,
    Map<PlannedSymbol["role"], PlannedSymbol>
  >();
  for (const symbol of base.symbols) {
    if (symbol.owner[0] !== "endpoint") continue;
    const id = symbol.owner[1];
    const roles = allocated.get(id) ?? new Map();
    roles.set(symbol.role, symbol);
    allocated.set(id, roles);
  }
  for (const selection of [...selections].sort((a, b) =>
    compare(a.endpointId, b.endpointId),
  )) {
    const { endpointId, keySafeParameters } = selection;
    const endpoint = Object.hasOwn(input.ir.endpoints, endpointId)
      ? input.ir.endpoints[endpointId]
      : undefined;
    const lookup = allocated.get(endpointId);
    const service = lookup?.get("service");
    const inputSymbol = lookup?.get("input");
    const schema = lookup?.get("input-schema");
    if (
      !endpoint ||
      !service ||
      !inputSymbol ||
      !schema ||
      (endpoint.responseKind !== "empty" && !lookup?.has("data-schema"))
    ) {
      fail();
      continue;
    }
    // The service planner already verified this proof against the current source and policy.
    const admittedSource = authority.admissions.get(endpointId)?.source;
    const method = admittedSource?.method;
    const query =
      endpoint.query.kind === "query" &&
      method === "GET" &&
      endpoint.responseKind === "data";
    const mutation = endpoint.query.kind === "mutation" && method === "POST";
    const invalidates = sortedSet(endpoint.query.invalidates ?? []);
    const fields = sortedSet(keySafeParameters ?? []);
    const declared = sortedSet(
      endpoint.parameters.map(({ in: group, name }) => `${group}.${name}`),
    );
    if (
      (!query && !mutation) ||
      (query &&
        (keySafeParameters === undefined ||
          fields.length !== keySafeParameters.length ||
          JSON.stringify(fields) !== JSON.stringify(declared) ||
          invalidates.length ||
          endpoint.parameters.some(
            ({ in: group }) => group !== "path" && group !== "query",
          ))) ||
      (mutation &&
        (keySafeParameters !== undefined ||
          invalidates.length !== (endpoint.query.invalidates?.length ?? 0) ||
          invalidates.some(
            (id) =>
              !ids.has(id) ||
              !Object.hasOwn(input.ir.endpoints, id) ||
              input.ir.endpoints[id].query.kind !== "query",
          )))
    ) {
      fail();
      continue;
    }
    const name = endpoint.name;
    const pascal = pascalEndpoint(name);
    const path = service.path.replace(
      /service\.ts$/u,
      query ? "queries.ts" : "mutations.ts",
    );
    const roles: [PlannedSymbol["role"], string][] = query
      ? [
          ["query-key", `${name}QueryKey`],
          ["query-options", `${name}QueryOptions`],
          ["query-hook", `use${pascal}Query`],
          ["query-fetch", `fetch${pascal}Query`],
        ]
      : [
          ["mutation-options", `${name}MutationOptions`],
          ["mutation-hook", `use${pascal}Mutation`],
        ];
    const symbols = roles.map(([role, exportName]): PlannedSymbol => ({
      path,
      role,
      exportName,
      owner: ["endpoint", endpointId],
    }));
    const group = modules.get(path) ?? [];
    group.push({
      endpointId,
      symbols,
      service,
      input: inputSymbol,
      schema,
      fields,
      pathLength:
        admittedSource!.path.length -
        endpoint.parameters.reduce(
          (length, { in: location, name }) =>
            length + (location === "path" ? name.length + 2 : 0),
          0,
        ),
      invalidates,
    });
    modules.set(path, group);
  }
  if (problems.any) return problems.failure();
  const symbols: PlannedSymbol[] = [
    ...base.symbols,
    ...["captureKey", "queryScope", "invalidateSuccess", "QueryScope"].map(
      (exportName): PlannedSymbol => ({
        path: scopePath,
        role: "query-scope-internal",
        owner,
        exportName,
      }),
    ),
    ...["bindQueryScope", "retireQueryScope"].map(
      (exportName): PlannedSymbol => ({
        path: scopePath,
        role: "query-scope",
        owner,
        exportName,
      }),
    ),
  ];
  const artifacts: PlannedArtifact[] = [
    { path: scopePath, kind: "query-scope", owners: [owner], dependencies: [] },
  ];
  const drafts: TextDraft[] = [{ path: scopePath, content: scopeSource }];
  const barrelAdditions = new Map([[rootPath, [scopePath]]]);
  for (const [path, list] of modules) {
    const query = path.endsWith("/queries.ts");
    const dependencies = sortedSet([
      scopePath,
      ...list.flatMap(({ service, input, schema }) => [
        service.path,
        input.path,
        ...(query ? [schema.path] : []),
      ]),
    ]);
    artifacts.push({
      path,
      kind: query ? "queries" : "mutations",
      dependencies,
      owners: list.map(({ endpointId }) => ["endpoint", endpointId]),
    });
    symbols.push(...list.flatMap(({ symbols }) => symbols));
    drafts.push(renderHelpers(path, scopePath, list, query));
    const barrel = `${path.slice(0, path.lastIndexOf("/"))}/index.ts`;
    const add = barrelAdditions.get(barrel) ?? [];
    add.push(path);
    barrelAdditions.set(barrel, add);
  }
  for (const artifact of base.artifacts) {
    const add = barrelAdditions.get(artifact.path);
    const dependencies = add
      ? sortedSet([...artifact.dependencies, ...add])
      : artifact.dependencies;
    if (add) {
      const names = new Set<string>();
      for (const { path, exportName, role } of symbols) {
        if (role === "query-scope-internal") continue;
        if (path !== artifact.path && !dependencies.includes(path)) continue;
        const name = fold(exportName);
        if (names.has(name))
          problems.report(
            "GEN_SYMBOL_COLLISION",
            "Query helpers collide with another planned barrel export.",
          );
        names.add(name);
      }
    }
    artifacts.push({ ...artifact, dependencies });
  }
  validateArtifactGraph(artifacts, problems);
  if (problems.any) return problems.failure();
  artifacts.sort((a, b) => compare(a.path, b.path));
  symbols.sort(
    (a, b) => compare(a.path, b.path) || compare(a.exportName, b.exportName),
  );
  const inputDigest = sha256(
    canonicalJson({
      base: base.inputDigest,
      query: "5.108.4",
      artifacts,
      symbols,
      helpers: [...modules.values()]
        .flat()
        .map(({ endpointId, fields, invalidates }) => ({
          endpointId,
          fields,
          invalidates,
        })),
    }),
  );
  return {
    ok: true,
    diagnostics: [],
    value: { plan: { ...base, inputDigest, artifacts, symbols }, drafts },
  };
}

/** Generate helpers only with the same admission and static mandatory validators as their services. */
export function renderQueryGeneration(
  input: GenerationInput,
  selections: readonly QuerySelection[],
  authority: DirectServiceAuthority,
): Outcome<{ plan: ResolvedPlan; artifacts: readonly Artifact[] }> {
  if (!selections.length) {
    const base = planDirectServices(input, [], authority);
    if (!base.ok) return base;
    const types = emitTypeArtifacts(input, base.value.plan);
    if (!types.ok) return types;
    const plan = base.value.plan;
    const finalized = finalizeArtifacts(plan, types.value);
    return finalized.ok
      ? { ...finalized, value: { plan, artifacts: finalized.value } }
      : finalized;
  }
  const direct = planDirectServices(
    input,
    selections.map(({ endpointId }) => endpointId),
    authority,
  );
  if (!direct.ok) return direct;
  const schemas = addSchemaArtifacts(input, direct.value.plan);
  if (!schemas.ok) return schemas;
  const planned = planHelpers(input, schemas.value.plan, selections, authority);
  if (!planned.ok) return planned;
  const { plan, drafts } = planned.value;
  const validators = emitSchemaArtifacts(input, schemas.value.bindings);
  if (!validators.ok) return validators;
  const services = renderDirectServices(
    input,
    direct.value.typePlan,
    direct.value.targets,
    authority,
    plan,
  );
  if (!services.ok) return services;
  const types = emitTypeArtifacts(input, plan);
  if (!types.ok) return types;
  const finalized = finalizeArtifacts(plan, [
    ...types.value,
    ...services.value,
    ...validators.value,
    ...drafts,
  ]);
  return finalized.ok
    ? { ...finalized, value: { plan, artifacts: finalized.value } }
    : finalized;
}

export function generateQueryHelpers(
  input: GenerationInput,
  selections: readonly QuerySelection[],
  authority: DirectServiceAuthority,
): Outcome<readonly Artifact[]> {
  const result = renderQueryGeneration(input, selections, authority);
  return result.ok ? { ...result, value: result.value.artifacts } : result;
}
