import type { Json, SchemaNode } from "@frontspan/core";
import type {
  GenerationInput,
  Outcome,
  TextDraft,
} from "../internal/contracts.js";
import {
  compare,
  Problems,
  safeGeneratedPath,
} from "../internal/validation.js";
import { reachableSchemas } from "../plan/graph.js";
import { namespaceName } from "../plan/names.js";

/** Schema bindings are allocated by the caller; the renderer never chooses public names or files. */
export type SchemaBinding = Readonly<{
  path: string;
  exportName: string;
  /** Sorted, unique generated module paths for the whole defining file. */
  dependencies?: readonly string[];
}> &
  (
    | Readonly<{ schemaId: string }>
    | Readonly<{ inputEndpointId: string }>
    | Readonly<{ dataEndpointId: string }>
  );
type ModelBinding = SchemaBinding & Readonly<{ schemaId: string }>;

type Expression = { value: string; type: string };
type Field = { key: string; expression: Expression; optional: boolean };

function object(
  fields: readonly Field[],
  reserve: (units: number) => boolean,
  extra?: Expression,
  open = false,
): Expression | undefined {
  // Declared fields must fit the TS index signature as in the types emitter.
  // Count every insertion of a child expression before building the parent.
  const index = !extra
    ? []
    : open && fields.length
      ? ["unknown"]
      : [
          ...new Set([
            extra.type,
            ...fields.map(({ expression }) => expression.type),
            ...(fields.some(({ optional }) => optional) ? ["undefined"] : []),
          ]),
        ];
  const size =
    64 +
    (extra?.value.length ?? 0) +
    index.reduce((units, type) => units + type.length + 3, 0);
  if (!reserve(size)) return;
  const encoded: string[] = [];
  for (const { key, expression, optional } of fields) {
    if (
      !reserve(
        key.length +
          expression.type.length +
          expression.value.length +
          (optional ? 25 : 12),
      )
    )
      return;
    const quoted = quote(key);
    if (!reserve(quoted.length * 2 - key.length)) return;
    encoded.push(quoted);
  }
  const shape = `{ ${fields
    .map(
      ({ expression, optional }, i) =>
        `${encoded[i]}: ${expression.value}${optional ? ".optional()" : ""}`,
    )
    .join(", ")} }`;
  const known = `{ ${fields
    .map(
      ({ expression, optional }, i) =>
        `${encoded[i]}${optional ? "?" : ""}: ${expression.type}`,
    )
    .join("; ")} }`;
  if (!extra) return { value: `z.strictObject(${shape})`, type: known };
  return {
    value: `z.object(${shape}).catchall(${extra.value})`,
    type: `${known} & { [key: string]: ${index.join(" | ")} }`,
  };
}

const reservedKeys = ["__proto__", "constructor", "prototype"];
// Zod reads declared fields through the prototype chain, including absent optional fields.
const unsupportedField = (key: string) =>
  reservedKeys.includes(key) || Object.hasOwn(Object.prototype, key);
const jsonType = "_Json";
const jsonDefinition = `type ${jsonType} = null | boolean | number | string | ${jsonType}[] | { [key: string]: ${jsonType} };`;

const quote = (value: Json) =>
  JSON.stringify(value)
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
const unsupported = "GEN_ZOD_UNSUPPORTED_SCHEMA";
const invalidPlan = "GEN_ZOD_INVALID_BINDING";

// Zod object modes can normalize JS-only input or omit prototype-sensitive keys.
// Check the finite JSON data model before parsing rather than accepting a lossy result.
// Limit container nesting before handing recursive data to Zod's parser.
const maxValueDepth = 64;
const jsonGuard = `function _isJson(value: unknown): boolean {
  const ancestors = new Set<object>();
  const pending: { value: unknown; depth: number; leave?: true }[] = [{ value, depth: 0 }];
  while (pending.length) {
    const entry = pending.pop()!;
    const next = entry.value;
    if (next === null || typeof next === "string" || typeof next === "boolean") continue;
    if (typeof next === "number" && Number.isFinite(next)) continue;
    if (typeof next !== "object" || next === null) return false;
    if (entry.leave) { ancestors.delete(next); continue; }
    if (entry.depth >= ${maxValueDepth} || ancestors.has(next)) return false;
    ancestors.add(next);
    pending.push({ value: next, depth: entry.depth, leave: true });
    const array = Array.isArray(next);
    const prototype: unknown = Object.getPrototypeOf(next);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return false;
    const keys = Reflect.ownKeys(next);
    if (array && keys.length !== next.length + 1) return false;
    for (const key of keys) {
      if (array && key === "length") continue;
      if (typeof key !== "string" || ${quote(reservedKeys)}.includes(key)) return false;
      if (array && (!/^(?:0|[1-9][0-9]*)$/.test(key) || Number(key) >= next.length)) return false;
      const descriptor = Object.getOwnPropertyDescriptor(next, key);
      if (!descriptor?.enumerable || !("value" in descriptor)) return false;
      pending.push({ value: descriptor.value, depth: entry.depth + 1 });
    }
  }
  return true;
}`;

function schemaPath(root: string, path: string): boolean {
  if (!path.startsWith(`${root}/`) || !safeGeneratedPath(path)) return false;
  const [domain, file, ...rest] = path.slice(root.length + 1).split("/");
  return (
    rest.length === 0 &&
    file === "schemas.ts" &&
    namespaceName(domain) !== undefined
  );
}

function primitive(type: string): Expression | undefined {
  switch (type) {
    case "string":
      return { value: "z.string()", type };
    case "number":
      return { value: "z.number()", type };
    case "integer":
      return { value: "z.number().refine(Number.isInteger)", type: "number" };
    case "boolean":
      return { value: "z.boolean()", type };
    case "null":
      return { value: "z.null()", type };
  }
}

function literalMatches(types: readonly string[], value: Json): boolean {
  return (
    types.length === 0 ||
    (value === null
      ? types.includes("null")
      : types.includes(typeof value) ||
        (types.includes("integer") &&
          typeof value === "number" &&
          Number.isInteger(value)))
  );
}

function literals(
  schema: SchemaNode,
  types: readonly string[],
): Expression | undefined {
  const values = schema.const !== undefined ? [schema.const] : schema.enum;
  if (
    !values ||
    values.length === 0 ||
    values.some(
      (v) =>
        (v !== null && typeof v === "object") ||
        (typeof v === "number" && !Number.isFinite(v)) ||
        !literalMatches(types, v),
    )
  )
    return;
  const tokens = [...new Set(values.map(quote))].sort(compare);
  return {
    value:
      tokens.length === 1
        ? `z.literal(${tokens[0]})`
        : `z.literal([${tokens.join(", ")}])`,
    type: tokens.join(" | "),
  };
}

/** Standalone validators for selected models, grouped inputs and JSON endpoint data. */
export function emitSchemaArtifacts(
  input: GenerationInput,
  bindings: readonly SchemaBinding[],
): Outcome<readonly TextDraft[]> {
  const problems = new Problems();
  const reachable = reachableSchemas(
    Object.values(input.ir.endpoints),
    input.ir.schemas,
    problems,
  );
  const symbols = new Map<string, ModelBinding>();
  const inputs = new Set<string>();
  const results = new Set<string>();
  const files = new Map<string, Map<string, SchemaBinding>>();

  for (const binding of bindings) {
    const { path, exportName } = binding;
    const targets = ["schemaId", "inputEndpointId", "dataEndpointId"].filter(
      (key) => Object.hasOwn(binding, key),
    );
    const selected =
      "schemaId" in binding
        ? reachable.has(binding.schemaId) && !symbols.has(binding.schemaId)
        : "inputEndpointId" in binding
          ? Object.hasOwn(input.ir.endpoints, binding.inputEndpointId) &&
            !inputs.has(binding.inputEndpointId)
          : Object.hasOwn(input.ir.endpoints, binding.dataEndpointId) &&
            !results.has(binding.dataEndpointId);
    if (
      targets.length !== 1 ||
      !selected ||
      !safeGeneratedPath(input.generatedRoot) ||
      !schemaPath(input.generatedRoot, path) ||
      !/^[A-Za-z][A-Za-z0-9]*Schema$/u.test(exportName) ||
      files.get(path)?.has(exportName)
    ) {
      problems.report(
        invalidPlan,
        "A validator binding is ambiguous, duplicated, unselected or outside the planned schema surface.",
      );
      continue;
    }
    if ("schemaId" in binding) symbols.set(binding.schemaId, binding);
    else if ("inputEndpointId" in binding) inputs.add(binding.inputEndpointId);
    else results.add(binding.dataEndpointId);

    if (!files.has(path)) files.set(path, new Map());
    files.get(path)!.set(exportName, binding);
  }
  if (problems.any) return problems.failure();

  const drafts: TextDraft[] = [];
  const dependencyCounts = new Map<string, number>();
  const importers = new Map<string, string[]>();
  // Bound visits as well as repeated inline object text, which can grow
  // faster than the number of visited schemas (typed catchall unions).
  let remainingExpansion = 16_384;
  const consumeExpansion = () => {
    if (remainingExpansion-- > 0) return true;
    problems.report(
      "GEN_ZOD_EXPANSION_LIMIT",
      "Selected validators exceed the supported inline expansion limit.",
    );
    return false;
  };
  let textBudget = 2 * 1024 * 1024;
  const reserveText = (units: number) => {
    textBudget -= units;
    if (textBudget >= 0) return true;
    problems.report(
      "GEN_ZOD_EXPANSION_LIMIT",
      "Selected validators exceed the supported object text budget.",
    );
    return false;
  };
  for (const [path, bindings] of [...files].sort(([a], [b]) => compare(a, b))) {
    const imports = new Map<string, { binding: ModelBinding; alias: string }>();
    let usesJson = false;

    const fail = (code = unsupported): undefined => {
      problems.report(
        code,
        "A selected schema cannot be represented by the supported Zod emitter.",
      );
      return undefined;
    };
    const render = (
      id: string,
      stack: ReadonlySet<string>,
      definition = false,
    ): Expression | undefined => {
      if (!consumeExpansion()) return;
      const symbol = symbols.get(id);
      if (symbol && !definition) {
        if (symbol.path !== path) {
          const alias = imports.get(id)?.alias ?? `_import${imports.size}`;
          imports.set(id, { binding: symbol, alias });
          return {
            value: `z.lazy(() => ${alias})`,
            type: `z.output<typeof ${alias}>`,
          };
        }
        return {
          value: `z.lazy(() => _${symbol.exportName})`,
          type: `_${symbol.exportName}Value`,
        };
      }
      if (stack.has(id) || stack.size >= 64) return fail();
      const node = reachable.get(id)?.schema;
      if (
        !node ||
        node.booleanSchema !== undefined ||
        node.allOf !== undefined ||
        node.anyOf !== undefined ||
        node.oneOf !== undefined ||
        node.discriminator !== undefined ||
        node.readOnly ||
        node.writeOnly ||
        node.format !== undefined ||
        Object.keys(node.constraints ?? {}).length
      )
        return fail();
      const next = new Set(stack).add(id);
      const types = [...new Set(node.types ?? [])].sort(compare);
      const record =
        node.properties !== undefined ||
        node.required !== undefined ||
        node.additionalProperties !== undefined;
      if (node.ref !== undefined) {
        if (
          types.length ||
          node.enum !== undefined ||
          node.const !== undefined ||
          record ||
          node.items !== undefined
        )
          return fail();
        // A chain of aliases without a shape never consumes a value, even when every alias is allocated.
        const chain = new Set([id]);
        for (
          let target: string | undefined = node.ref;
          target !== undefined;
          target = reachable.get(target)?.schema.ref
        ) {
          if (!consumeExpansion()) return;
          if (chain.has(target)) return fail();
          chain.add(target);
        }
        return render(node.ref, next);
      }
      if (node.enum !== undefined || node.const !== undefined) {
        if (
          record ||
          node.items !== undefined ||
          (node.enum !== undefined && node.const !== undefined)
        )
          return fail();
        return literals(node, types) ?? fail();
      }
      if (node.items !== undefined && !types.includes("array")) return fail();
      if (record && !types.includes("object")) return fail();
      if (
        !types.length ||
        ((types.includes("array") || types.includes("object")) &&
          types.filter((t) => t !== "null").length !== 1)
      )
        return fail();

      const parts: Expression[] = [];
      for (const type of types) {
        let expression: Expression | undefined;
        if (type === "array") {
          const element =
            node.items === undefined ? undefined : render(node.items, next);
          if (!element) return fail();
          expression = {
            value: `z.array(${element.value})`,
            type: `(${element.type})[]`,
          };
        } else if (type === "object") {
          const required = new Set(node.required ?? []);
          const properties = node.properties ?? {};
          if ([...required].some((key) => !Object.hasOwn(properties, key)))
            return fail();
          const fields: Field[] = [];
          for (const key of Object.keys(properties).sort(compare)) {
            if (unsupportedField(key)) return fail();
            const property = render(properties[key], next);
            if (!property) return;
            fields.push({
              key,
              expression: property,
              optional: !required.has(key),
            });
          }
          if (node.additionalProperties === false)
            expression = object(fields, reserveText);
          else if (typeof node.additionalProperties === "string") {
            const extra = render(node.additionalProperties, next);
            if (!extra) return;

            expression = object(fields, reserveText, extra);
          } else {
            if (!fields.length) usesJson = true;
            expression = object(
              fields,
              reserveText,
              { value: "z.json()", type: jsonType },
              true,
            );
          }
        } else expression = primitive(type);
        if (!expression) return problems.any ? undefined : fail();
        parts.push(expression);
      }
      return parts.length === 1
        ? parts[0]
        : {
            value: `z.union([${parts.map(({ value }) => value).join(", ")}])`,
            type: parts.map(({ type }) => type).join(" | "),
          };
    };

    function renderInput(endpointId: string): Expression | undefined {
      const endpoint = input.ir.endpoints[endpointId];
      if (endpoint.parameters.some(({ in: location }) => location === "cookie"))
        return fail();
      const groups: Field[] = [];
      for (const [location, key] of [
        ["path", "path"],
        ["query", "query"],
        ["header", "headers"],
      ] as const) {
        const parameters = endpoint.parameters
          .filter((parameter) => parameter.in === location)
          .sort((a, b) => compare(a.name, b.name));
        if (!parameters.length) continue;
        const fields: Field[] = [];
        const names = new Set<string>();
        for (const { name, schema, required } of parameters) {
          if (
            unsupportedField(name) ||
            names.has(name) ||
            (location === "path" && !required)
          )
            return fail();
          names.add(name);
          const expression = render(schema, new Set());
          if (!expression) return;
          fields.push({ key: name, expression, optional: !required });
        }
        const expression = object(fields, reserveText);
        if (!expression) return;
        groups.push({
          key,
          expression,
          optional: fields.every(({ optional }) => optional),
        });
      }
      if (endpoint.request) {
        const [media] = endpoint.request.media;
        if (
          endpoint.request.media.length !== 1 ||
          media?.contentType !== "application/json" ||
          media.schema === undefined ||
          media.encoding !== undefined
        )
          return fail();
        const expression = render(media.schema, new Set());
        if (!expression) return;
        groups.push({
          key: "body",
          expression,
          optional: !endpoint.request.required,
        });
      }
      return object(groups, reserveText);
    }

    function renderData(endpointId: string): Expression | undefined {
      const endpoint = input.ir.endpoints[endpointId];
      const [response] = endpoint.success;
      const media = response?.media[0];
      const mapping = endpoint.responseMapping;
      if (
        endpoint.responseKind !== "data" ||
        (mapping !== undefined &&
          (Object.keys(mapping).length !== 1 || mapping.data !== "")) ||
        endpoint.success.length !== 1 ||
        (response?.status !== "200" && response?.status !== "201") ||
        response.media.length !== 1 ||
        media?.contentType !== "application/json" ||
        media.schema === undefined ||
        media.encoding !== undefined
      )
        return fail();
      return render(media.schema, new Set());
    }

    const lines: string[] = [];
    let complete = true;
    for (const binding of [...bindings.values()].sort((a, b) =>
      compare(a.exportName, b.exportName),
    )) {
      const { exportName } = binding;
      const expression =
        "schemaId" in binding
          ? render(binding.schemaId, new Set(), true)
          : "inputEndpointId" in binding
            ? renderInput(binding.inputEndpointId)
            : renderData(binding.dataEndpointId);
      if (!expression) {
        complete = false;
        continue;
      }
      const type = `_${exportName}Value`;
      lines.push(`type ${type} = ${expression.type};`);
      // Zod's optional inference includes explicit undefined; the guard rejects it before parsing.
      lines.push(
        `const _${exportName}: z.ZodType<${type}> = ${expression.value} as z.ZodType<${type}>;`,
      );
      lines.push(
        `export const ${exportName} = z.custom<unknown>(_isJson).pipe(_${exportName});`,
      );
    }
    const imported = [...imports.values()].map(
      ({ binding, alias }) =>
        `import { ${binding.exportName} as ${alias} } from ${quote(`../${binding.path.split("/").at(-2)}/schemas.js`)};`,
    );
    const dependencies = [
      ...new Set([...imports.values()].map(({ binding }) => binding.path)),
    ].sort(compare);
    if (
      complete &&
      [...bindings.values()].some(
        ({ dependencies: planned }) =>
          planned !== undefined &&
          (planned.length !== dependencies.length ||
            dependencies.some(
              (dependency, index) => planned[index] !== dependency,
            )),
      )
    )
      problems.report(
        invalidPlan,
        "Emitted schema imports do not match the defining file's planned dependencies.",
      );
    dependencyCounts.set(path, dependencies.length);
    for (const dependency of dependencies) {
      const parents = importers.get(dependency) ?? [];
      parents.push(path);
      importers.set(dependency, parents);
    }
    drafts.push({
      path,
      content: [
        "// Generated by Frontspan. Do not edit.",
        'import { z } from "zod/v4";',
        ...imported,
        ...(usesJson ? [jsonDefinition] : []),

        jsonGuard,
        ...lines,
        "",
      ].join("\n"),
    });
  }
  // Recursive validators must be placed together by the allocator, not linked through cyclic modules.
  const leaves = [...dependencyCounts]
    .filter(([, count]) => count === 0)
    .map(([path]) => path);
  for (let path = leaves.pop(); path !== undefined; path = leaves.pop()) {
    dependencyCounts.delete(path);
    for (const parent of importers.get(path) ?? []) {
      const remaining = dependencyCounts.get(parent)! - 1;
      dependencyCounts.set(parent, remaining);
      if (remaining === 0) leaves.push(parent);
    }
  }
  if (dependencyCounts.size)
    problems.report(
      invalidPlan,
      "Recursive validator dependencies must share a schema module.",
    );
  return problems.any
    ? problems.failure()
    : { ok: true, value: drafts, diagnostics: [] };
}
