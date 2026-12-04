import type {
  GenerationInput,
  Outcome,
  ResolvedPlan,
  TextDraft,
} from "../internal/contracts.js";
import { fold } from "../internal/validation.js";
import { Findings } from "../types/diagnostics.js";
import { indexPlan, type PlanIndex } from "../types/plan-index.js";
import {
  compare,
  generatedHeader,
  isExportName,
  isModulePath,
  moduleSpecifier,
  stringLiteral,
} from "../types/syntax.js";
import { renderTypes } from "../types/index.js";
import {
  admitDirectOperation,
  type DirectOperation,
  type DirectServiceAuthority,
} from "./admission.js";

export type {
  DirectServiceAdmission,
  DirectServiceAuthority,
} from "./admission.js";

/** Service allocations projected by the shared planner for this renderer. */
export type ServiceTarget = Readonly<{
  endpointId: string;
  path: string;
  exportName: string;
  dependencies: readonly string[];
}>;

type Validators = Readonly<{
  path: string;
  inputName: string;
  dataName?: string;
}>;

type Binding = Readonly<{
  name: string;
  operation: DirectOperation;
  typesPath: string;
  inputName: string;
  dataName: string;
  validators?: Validators;
}>;

const runtimeBinder = "frontspanBindDirectOperation";

function draft(path: string, bindings: readonly Binding[]): TextDraft {
  const sorted = [...bindings].sort((a, b) => compare(a.name, b.name));
  const taken = new Set(sorted.map(({ name }) => name));
  const namespaces = new Map<string, string>();
  const typesPaths = [
    ...new Set(sorted.map(({ typesPath }) => typesPath)),
  ].sort(compare);
  let suffix = 0;
  for (const typesPath of typesPaths) {
    let namespace: string;
    do {
      namespace = `FrontspanTypes${suffix++}`;
    } while (taken.has(namespace));
    namespaces.set(typesPath, namespace);
  }
  const imports = [...namespaces]
    .map(
      ([typesPath, namespace]) =>
        `import type * as ${namespace} from ${stringLiteral(moduleSpecifier(path, typesPath))};\n`,
    )
    .join("");
  let schemaNamespace = "FrontspanSchemas";
  while (taken.has(schemaNamespace))
    schemaNamespace = `FrontspanSchemas${suffix++}`;
  const schemaPath = sorted[0]?.validators?.path;
  const schemaImport =
    schemaPath === undefined
      ? ""
      : `import * as ${schemaNamespace} from ${stringLiteral(moduleSpecifier(path, schemaPath))};\n`;
  const declarations = sorted.map(
    ({ name, operation, typesPath, inputName, dataName, validators }) => {
      const input = `${namespaces.get(typesPath)}.${inputName}`;
      const data = `${namespaces.get(typesPath)}.${dataName}`;
      const json = operation.success.kind === "json";
      const inputCheck =
        validators === undefined
          ? "binding.checkInput"
          : `(value: unknown): value is ${input} => ${schemaNamespace}.${validators.inputName}.safeParse(value).success`;
      const dataCheck =
        validators === undefined
          ? "binding.checkData"
          : `(value: unknown): value is ${data} => ${schemaNamespace}.${validators.dataName}.safeParse(value).success`;
      return [
        `export function ${name}(`,
        `  binding: Readonly<{`,
        `    origin: string;`,
        ...(validators === undefined
          ? [
              `    checkInput: (value: unknown) => value is ${input};`,
              ...(json
                ? [`    checkData: (value: unknown) => value is ${data};`]
                : []),
            ]
          : []),
        `  }>,`,
        `  fetchImpl?: typeof globalThis.fetch,`,
        `) {`,
        `  return ${runtimeBinder}(`,
        `    {`,
        `      access: "public-direct",`,
        `      origin: binding.origin,`,
        `      method: ${stringLiteral(operation.method)},`,
        `      path: ${stringLiteral(operation.path)},`,
        ...(operation.query.length
          ? [`      query: [${operation.query.map(stringLiteral).join(", ")}],`]
          : []),
        `      checkInput: ${inputCheck},`,
        `      success: { kind: ${stringLiteral(operation.success.kind)}, status: ${operation.success.status}${json ? `, checkData: ${dataCheck}` : ""} },`,
        `    },`,
        `    fetchImpl,`,
        `  );`,
        `}`,
      ].join("\n");
    },
  );
  return {
    path,
    content:
      `${generatedHeader}\nimport { bindDirectOperation as ${runtimeBinder} } from "@frontspan/http";\n` +
      `${schemaImport}${imports}\n${declarations.join("\n\n")}\n`,
  };
}

function plannedValidators(
  plan: PlanIndex,
  path: string,
  endpointId: string,
  name: string,
  typesPath: string,
  json: boolean,
): Validators | undefined {
  const service = plan.artifacts.get(path);
  const schemaPath = `${path.slice(0, path.lastIndexOf("/"))}/schemas.ts`;
  const schema = plan.artifacts.get(schemaPath);
  if (
    service?.kind !== "service" ||
    schema?.kind !== "schemas" ||
    service.dependencies.length !== 2 ||
    !service.dependencies.includes(typesPath) ||
    !service.dependencies.includes(schemaPath) ||
    !plan.symbolsByPath
      .get(path)
      ?.some(
        ({ role, owner, exportName }) =>
          role === "service" && owner[1] === endpointId && exportName === name,
      )
  )
    return;
  const symbols =
    plan.symbolsByPath
      .get(schemaPath)
      ?.filter(
        ({ owner }) => owner[0] === "endpoint" && owner[1] === endpointId,
      ) ?? [];
  const inputs = symbols.filter(({ role }) => role === "input-schema");
  const results = symbols.filter(({ role }) => role === "data-schema");
  if (inputs.length !== 1 || results.length !== (json ? 1 : 0)) return;
  const inputName = inputs[0].exportName;
  return json
    ? { path: schemaPath, inputName, dataName: results[0].exportName }
    : { path: schemaPath, inputName };
}

/** No origin resolution, validators or transport are implemented by the emitter. */
export function renderDirectServices(
  input: GenerationInput,
  typePlan: ResolvedPlan,
  targets: readonly ServiceTarget[],
  authority: DirectServiceAuthority,
  validatedPlan?: ResolvedPlan,
): Outcome<readonly TextDraft[]> {
  if (targets.length === 0) return { ok: true, diagnostics: [], value: [] };
  const findings = new Findings();
  const types = indexPlan(input, typePlan, findings.report);
  if (types === undefined) return { ok: false, diagnostics: findings.list() };
  const validated =
    validatedPlan === undefined
      ? undefined
      : indexPlan(input, validatedPlan, findings.report);
  if (validatedPlan !== undefined && validated === undefined)
    return { ok: false, diagnostics: findings.list() };
  const typeDrafts = renderTypes(input, typePlan);
  if (!typeDrafts.ok) return typeDrafts;
  const paths = new Map<string, Binding[]>();
  const occupied = new Map(
    [...types.artifacts.keys()].map((path) => [fold(path), path]),
  );
  const endpoints = new Set<string>();
  const invalidTarget = (endpointId: string) =>
    findings.report({
      code: "GEN_SERVICE_PLAN_INVALID",
      message:
        "A service target has inconsistent ownership, allocation, or type dependencies.",
      endpointId,
    });
  const sorted = [...targets].sort(
    (a, b) =>
      compare(a.path, b.path) ||
      compare(a.exportName, b.exportName) ||
      compare(a.endpointId, b.endpointId),
  );
  for (const { endpointId, path, exportName, dependencies } of sorted) {
    const inputSymbol = types.inputs.get(endpointId);
    const dataSymbol = types.data.get(endpointId);
    const endpoint = Object.hasOwn(input.ir.endpoints, endpointId)
      ? input.ir.endpoints[endpointId]
      : undefined;
    const previousPath = occupied.get(fold(path));
    if (
      !endpoint ||
      !inputSymbol ||
      !dataSymbol ||
      dataSymbol.path !== inputSymbol.path ||
      !isModulePath(path) ||
      !path.startsWith(`${input.generatedRoot}/`) ||
      path !==
        `${inputSymbol.path.slice(0, inputSymbol.path.lastIndexOf("/"))}/service.ts` ||
      !isExportName(exportName) ||
      exportName === runtimeBinder ||
      dependencies.length !== 1 ||
      dependencies[0] !== inputSymbol.path ||
      endpoints.has(endpointId) ||
      (previousPath !== undefined &&
        (previousPath !== path || !paths.has(path))) ||
      paths.get(path)?.some(({ name }) => name === exportName)
    ) {
      invalidTarget(endpointId);
      continue;
    }
    const operation = admitDirectOperation(
      input.ir,
      endpoint,
      typePlan.inputDigest,
      authority,
    );
    if (operation === undefined) {
      findings.report({
        code: "GEN_SERVICE_UNSUPPORTED",
        message:
          "A selected service lacks approved policy and mandatory validation or exceeds the shared public-direct contract.",
        endpointId,
      });
      continue;
    }
    const validators =
      validated === undefined
        ? undefined
        : plannedValidators(
            validated,
            path,
            endpointId,
            exportName,
            inputSymbol.path,
            operation.success.kind === "json",
          );
    if (validated !== undefined && validators === undefined) {
      findings.report({
        code: "GEN_SERVICE_PLAN_INVALID",
        message: "A service lacks its planned mandatory validator bindings.",
        endpointId,
      });
      continue;
    }
    endpoints.add(endpointId);
    occupied.set(fold(path), path);
    const list = paths.get(path) ?? [];
    list.push({
      name: exportName,
      operation,
      typesPath: inputSymbol.path,
      inputName: inputSymbol.exportName,
      dataName: dataSymbol.exportName,
      ...(validators === undefined ? {} : { validators }),
    });
    paths.set(path, list);
  }
  if (findings.failed) return { ok: false, diagnostics: findings.list() };
  return {
    ok: true,
    diagnostics: [],
    value: [...paths]
      .sort(([a], [b]) => compare(a, b))
      .map(([path, list]) => draft(path, list)),
  };
}
