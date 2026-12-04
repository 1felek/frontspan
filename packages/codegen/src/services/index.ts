import type {
  GenerationInput,
  Outcome,
  ResolvedPlan,
  TextDraft,
} from "../internal/contracts.js";
import { fold } from "../internal/validation.js";
import { Findings } from "../types/diagnostics.js";
import { indexPlan } from "../types/plan-index.js";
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
  type DirectServiceAdmission,
} from "./admission.js";

export type { DirectServiceAdmission } from "./admission.js";

/** Service allocations projected by the shared planner for this renderer. */
export type ServiceTarget = Readonly<{
  endpointId: string;
  path: string;
  exportName: string;
  dependencies: readonly string[];
}>;

type Binding = Readonly<{
  name: string;
  operation: DirectOperation;
  typesPath: string;
  inputName: string;
  dataName: string;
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
  const declarations = sorted.map(
    ({ name, operation, typesPath, inputName, dataName }) => {
      const input = `${namespaces.get(typesPath)}.${inputName}`;
      const data = `${namespaces.get(typesPath)}.${dataName}`;
      const json = operation.success.kind === "json";
      return [
        `export function ${name}(`,
        `  binding: Readonly<{`,
        `    origin: string;`,
        `    checkInput: (value: unknown) => value is ${input};`,
        ...(json
          ? [`    checkData: (value: unknown) => value is ${data};`]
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
        `      checkInput: binding.checkInput,`,
        `      success: { kind: ${stringLiteral(operation.success.kind)}, status: ${operation.success.status}${json ? ", checkData: binding.checkData" : ""} },`,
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
      `${imports}\n${declarations.join("\n\n")}\n`,
  };
}

/** No origin resolution, validators or transport are implemented by the emitter. */
export function renderDirectServices(
  input: GenerationInput,
  typePlan: ResolvedPlan,
  targets: readonly ServiceTarget[],
  admissions: ReadonlyMap<string, DirectServiceAdmission>,
): Outcome<readonly TextDraft[]> {
  if (targets.length === 0) return { ok: true, diagnostics: [], value: [] };
  const findings = new Findings();
  const types = indexPlan(input, typePlan, findings.report);
  if (types === undefined) return { ok: false, diagnostics: findings.list() };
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
      admissions.get(endpointId),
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
    endpoints.add(endpointId);
    occupied.set(fold(path), path);
    const list = paths.get(path) ?? [];
    list.push({
      name: exportName,
      operation,
      typesPath: inputSymbol.path,
      inputName: inputSymbol.exportName,
      dataName: dataSymbol.exportName,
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
