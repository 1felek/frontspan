import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import console from "node:console";
import { createRequire } from "node:module";
import { join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import {
  baseDialect,
  Budget,
  canonical,
  decode,
  digest,
  limits,
  policyGate,
  readFixture,
  referenceGate,
  Rejection,
} from "./admission.mjs";
import {
  assertCatalog,
  catalogView,
  compareCandidates,
  conversion,
  observeProjectedValidation,
} from "./observations.mjs";
import { validateProjected } from "./projection.mjs";

const [, , install, fixtures, core] = process.argv;
const require = createRequire(join(install, "package.json"));
const esm = (name) => import(pathToFileURL(require.resolve(name)).href);
const packages = {
  yaml: require("js-yaml"),
  swagger: require("@apidevtools/swagger-parser"),
  validator: await esm("@scalar/openapi-validator"),
  scalar: await esm("@scalar/openapi-parser"),
};
const { parseStrictJson: parseJson } = await import(pathToFileURL(core).href);
assert.equal(
  typeof parseJson,
  "function",
  "compiled core module must export parseStrictJson(text)",
);
const decoder = { yaml: packages.yaml, parseJson };
const raw = (value) => Buffer.from(JSON.stringify(value));
const fixture = (subdir, name) => readFixture(join(fixtures, subdir, name));
const edge = (name) => fixture("edge-cases", name);
const edgeValue = (name) => decode(edge(name), "json", decoder).value;
const rejectCode = (fn) => {
  try {
    fn();
    return null;
  } catch (error) {
    if (!(error instanceof Rejection)) throw error;
    return error.code;
  }
};

const matrix = [];
const projections = new Set();
for (const stem of ["swagger-2.0", "openapi-3.0", "openapi-3.1"]) {
  const pair = [];
  for (const format of ["json", "yaml"]) {
    const name = `${stem}.${format}`;
    const bytes = fixture("catalog-order", name);
    const parsed = decode(bytes, format, decoder);
    const version = policyGate(parsed);
    const sourceDigest = digest(canonical(parsed.value));
    const projection = catalogView(parsed.value);
    assertCatalog(projection);
    const projectionDigest = digest(canonical(projection));
    projections.add(projectionDigest);
    const candidates = await compareCandidates(parsed.value, packages);
    assert.equal(digest(canonical(parsed.value)), sourceDigest);
    assert(
      candidates.scalarValidator.ok &&
        candidates.scalarValidator.schemaMatchesSource &&
        candidates.scalarProjectedValidator.ok &&
        candidates.scalarProjectedValidator.schemaMatchesSource,
    );
    const comparable = { version, sourceDigest, projectionDigest, candidates };
    pair.push(comparable);
    matrix.push({ name, rawDigest: digest(bytes), ...comparable });
  }
  assert.equal(
    canonical(pair[0]),
    canonical(pair[1]),
    `${stem}: JSON/YAML results differ`,
  );
}
assert.equal(
  projections.size,
  1,
  "common fixture semantics differ across dialects",
);

const cases = {};
async function probe(
  name,
  bytes,
  gate,
  { beforePolicy = false, format = "json" } = {},
) {
  let parsed;
  let version;
  const result = rejectCode(() => {
    parsed = decode(bytes, format, decoder);
    version = policyGate(parsed);
  });
  assert.equal(result, gate, name);
  const sourceDigest = parsed ? digest(canonical(parsed.value)) : null;
  let candidates = null;
  if (parsed && (!result || beforePolicy)) {
    // Even when observing a dependency before the version/conformance gate, never admit external refs.
    referenceGate(parsed.references);
    candidates = await compareCandidates(parsed.value, packages, {
      projected: result === null,
    });
    assert.equal(digest(canonical(parsed.value)), sourceDigest);
  }
  cases[name] = {
    rawDigest: digest(bytes),
    sourceDigest,
    gate: result ?? "PASS",
    version: version ?? null,
    candidates,
  };
}
function assertProjectedPass(name, refs) {
  const result = cases[name].candidates.scalarProjectedValidator;
  assert.equal(result.ok, true, name);
  assert.equal(result.diagnostics.count, 0, name);
  assert.equal(result.schemaMatchesSource, true, name);
  assert.equal(result.inputUnchanged, true, name);
  assert.deepEqual(
    result.schemaShape,
    { refs, shared: 0, cycles: 0, truncated: false },
    name,
  );
}
const v31 = () => ({
  openapi: "3.1.0",
  info: { title: "Synthetic probe", version: "1.0.0" },
  paths: {},
});
const v3op = (operationId) => ({
  operationId,
  responses: { 200: { description: "Synthetic" } },
});
const compareBeforePolicy = { beforePolicy: true };
const missingInfo = v31();
delete missingInfo.info.version;
await probe(
  "missingInfoVersion",
  raw(missingInfo),
  "MISSING_OR_INVALID_INFO_VERSION",
  compareBeforePolicy,
);
await probe(
  "nonStringInfoVersion",
  raw({ ...missingInfo, info: { title: "Synthetic probe", version: 1 } }),
  "MISSING_OR_INVALID_INFO_VERSION",
  compareBeforePolicy,
);
const missingOpenapi = v31();
delete missingOpenapi.openapi;
await probe(
  "missingOpenapiVersion",
  raw(missingOpenapi),
  "MISSING_VERSION",
  compareBeforePolicy,
);
await probe(
  "duplicateOperationId",
  raw({
    ...v31(),
    paths: { "/one": { get: v3op("same") }, "/two": { post: v3op("same") } },
  }),
  "DUPLICATE_OPERATION_ID",
  compareBeforePolicy,
);
await probe(
  "openapi32",
  edge("unsupported-dialect.openapi-3.2.json"),
  "UNSUPPORTED_VERSION",
  compareBeforePolicy,
);
await probe(
  "unknownOpenapiLine",
  raw({ ...v31(), openapi: "3.10.0" }),
  "UNSUPPORTED_VERSION",
  compareBeforePolicy,
);
await probe("future31Patch", raw({ ...v31(), openapi: "3.1.99" }), null);
await probe(
  "conflictingVersions",
  raw({ ...v31(), swagger: "2.0" }),
  "CONFLICTING_VERSION",
  compareBeforePolicy,
);
await probe(
  "unapprovedDefaultDialect",
  raw({ ...v31(), jsonSchemaDialect: "https://example.invalid/dialect" }),
  "UNAPPROVED_DIALECT",
  compareBeforePolicy,
);
await probe(
  "unapprovedSchemaDialect",
  raw({
    ...v31(),
    components: {
      schemas: {
        Synthetic: {
          $schema: "https://example.invalid/dialect",
          type: "string",
        },
      },
    },
  }),
  "UNAPPROVED_DIALECT",
  compareBeforePolicy,
);
await probe(
  "approvedDefaultDialect",
  raw({ ...v31(), jsonSchemaDialect: baseDialect }),
  null,
);
const componentsOnly = {
  ...missingOpenapi,
  openapi: "3.1.0",
  components: { schemas: { Synthetic: { type: "string" } } },
};
delete componentsOnly.paths;
await probe("componentsOnly31", raw(componentsOnly), null);
await probe("brokenInternalRef", edge("broken-ref.openapi-3.1.json"), null);
await probe(
  "escapedInternalRef",
  edge("escaped-pointer.openapi-3.1.json"),
  null,
);
await probe("schemaEdges", edge("schema-edges.openapi-3.1.json"), null);
await probe(
  "pathItemAlias",
  edge("path-item-alias.openapi-3.1.json"),
  "UNSUPPORTED_PATH_ITEM_REF_SIBLINGS",
);
await probe(
  "pathItemRefOnly",
  raw({
    ...v31(),
    paths: { "/items": { $ref: "#/components/pathItems/Shared" } },
    components: { pathItems: { Shared: { get: v3op("getItems") } } },
  }),
  null,
);
await probe(
  "schemaRefWithSiblings",
  raw({
    ...v31(),
    components: {
      schemas: {
        Base: { type: "string" },
        Constrained: { $ref: "#/components/schemas/Base", minLength: 1 },
      },
    },
  }),
  null,
);
assertProjectedPass("pathItemRefOnly", 1);
assertProjectedPass("schemaRefWithSiblings", 1);
await probe(
  "unsupportedSchemaKeyword",
  edge("unsupported-schema.openapi-3.1.json"),
  null,
);
await probe(
  "externalUrlRef",
  edge("forbidden-ref.openapi-3.1.json"),
  "EXTERNAL_OR_INVALID_REF",
);
await probe(
  "externalRelativeRef",
  edge("local-ref.openapi-3.1.json"),
  "EXTERNAL_OR_INVALID_REF",
);

const formBytes = edge("form-data.swagger-2.0.json");
await probe("formDataOriginal", formBytes, null);
const form = edgeValue("form-data.swagger-2.0.json");
const tsvInput = edgeValue("form-data.swagger-2.0.json");
tsvInput.paths["/documents"].post.parameters[0].collectionFormat = "tsv";
tsvInput.definitions = { OptionalNote: { type: "string", "x-nullable": true } };
const tsvBytes = raw(tsvInput);
await probe("formDataTsvWithNullable", tsvBytes, null);
const tsv = decode(tsvBytes, "json", decoder).value;
for (const name of ["formDataOriginal", "formDataTsvWithNullable"])
  assertProjectedPass(name, 0);
for (const key of ["ordinary", "valueOf", "toString"]) {
  const shadow = edgeValue("form-data.swagger-2.0.json");
  const parameters = shadow.paths["/documents"].post.parameters;
  const labels = parameters[0];
  // Same-shape, distinctly named parameters force comparison of legal extension data.
  labels["x-shadow"] = { [key]: "authored data" };
  parameters.splice(1, 0, {
    ...labels,
    name: "otherLabels",
    items: { ...labels.items },
    "x-shadow": { [key]: "authored data" },
  });
  const name = `formDataShadow_${key}`;
  await probe(name, raw(shadow), null);
  if (key === "ordinary") {
    assertProjectedPass(name, 0);
  } else {
    const result = cases[name].candidates.scalarProjectedValidator;
    assert.equal(result.ok, false, name);
    assert.equal(result.inputUnchanged, true, name);
    assert.deepEqual(
      result.diagnostics,
      {
        count: 1,
        truncated: false,
        entries: [
          {
            code: "VALIDATION",
            pointer: "",
            message: `a.${key} is not a function`,
          },
        ],
      },
      name,
    );
  }
}
const signedZeroBytes = Buffer.from(
  '{"openapi":"3.1.0","info":{"title":"Signed zero","version":"1.0.0"},"paths":{},"x-number":-0}',
);
assert.equal(decode(signedZeroBytes, "json", decoder).value["x-number"], -0);
await probe("negativeZero", signedZeroBytes, null);
// Probe the converter independently. A source rejection above never becomes an import success.
const upgrades = {
  multi: conversion(form, packages.scalar),
  tsvAndNullable: conversion(tsv, packages.scalar),
};

const yamlResponse = (status) =>
  Buffer.from(`openapi: 3.1.0
info: {title: Synthetic probe, version: "1.0.0"}
paths:
  /items:
    get:
      operationId: getItems
      responses:
        ${status}: {description: Synthetic}
`);
await probe("yamlQuotedResponseKey", yamlResponse('"200"'), null, {
  format: "yaml",
});
assertProjectedPass("yamlQuotedResponseKey", 0);
assert.equal(
  cases.yamlQuotedResponseKey.sourceDigest,
  digest(
    canonical({ ...v31(), paths: { "/items": { get: v3op("getItems") } } }),
  ),
);
await probe(
  "yamlUnquotedResponseKey",
  yamlResponse("200"),
  "YAML_NON_STRING_KEY",
  { format: "yaml" },
);
assert.equal(cases.yamlUnquotedResponseKey.candidates, null);

const yamlSources = {
  alias: ["x-anchor: &example {ok: true}\nx-alias: *example", "YAML_ALIAS"],
  depth: [`x-nested: ${"[".repeat(65)}0${"]".repeat(65)}`, "DEPTH"],
  beyondDefaultDepth: [
    `x-nested: ${"[".repeat(101)}0${"]".repeat(101)}`,
    "DEPTH",
  ],
  duplicate: ["x-duplicate: one\nx-duplicate: two", "YAML_DUPLICATE_KEY"],
  merge: ["x-map: {<<: {ok: true}}", "YAML_MERGE_KEY"],
  explicitMergeTag: ["x-map: {!!merge '<<': {ok: true}}", "YAML_PARSE"],
  customTag: ["x-tag: !synthetic 'text'", "YAML_PARSE"],
  nonfinite: ["x-number: .inf", "NON_JSON_VALUE"],
  booleanKey: ["x-map: {true: value}", "YAML_NON_STRING_KEY"],
  nullKey: ["x-map: {null: value}", "YAML_NON_STRING_KEY"],
  floatKey: ["x-map: {1.5: value}", "YAML_NON_STRING_KEY"],
  sequenceKey: ["x-map: {? [synthetic, key] : value}", "YAML_NON_STRING_KEY"],
  mappingKey: ["x-map: {? {synthetic: key} : value}", "YAML_NON_STRING_KEY"],
  mixedNumericAndStringKeys: [
    'x-map: {200: one, "200": two}',
    "YAML_NON_STRING_KEY",
  ],
  multipleDocuments: ["x-value: 1\n---\nx-value: 2", "YAML_PARSE"],
};
const yamlProbes = {};
for (const [name, [text, expected]] of Object.entries(yamlSources)) {
  const bounded = rejectCode(() => decode(Buffer.from(text), "yaml", decoder));
  assert.equal(bounded, expected, name);
  let defaultResult;
  try {
    const value = packages.yaml.load(text);
    defaultResult = {
      parsed: true,
      aliasIdentity:
        name === "alias" ? value["x-anchor"] === value["x-alias"] : undefined,
      literalMergeKey:
        name === "merge" ? Object.hasOwn(value["x-map"], "<<") : undefined,
      finite:
        name === "nonfinite" ? Number.isFinite(value["x-number"]) : undefined,
    };
  } catch (error) {
    defaultResult = { parsed: false, reason: error.reason };
  }
  yamlProbes[name] = { bounded, default: defaultResult };
}

const jsonProbes = {};
for (const [name, text, expected] of [
  ["duplicate", '{"synthetic":1,"synthetic":2}', "JSON_DUPLICATE_KEY"],
  ["overflow", '{"synthetic":1e999}', "JSON_PARSE"],
  ...["__proto__", "constructor", "prototype"].map((key) => [
    `forbiddenKey_${key}`,
    `{"x-object":{"${key}":null}}`,
    "FORBIDDEN_KEY",
  ]),
  ["depth64", "[".repeat(64) + "0" + "]".repeat(64), null],
  ["depth65", "[".repeat(65) + "0" + "]".repeat(65), "DEPTH"],
]) {
  jsonProbes[name] =
    rejectCode(() => decode(Buffer.from(text), "json", decoder)) ?? "PASS";
  assert.equal(jsonProbes[name], expected ?? "PASS", name);
}

const budgetChecks = {};
function budgetCheck(name, expected, check) {
  budgetChecks[name] = rejectCode(() => check(new Budget())) ?? "PASS";
  assert.equal(budgetChecks[name], expected, name);
}
const maxDoc = Buffer.alloc(limits.documentBytes);
budgetCheck("rawBytesAtLimit", "PASS", (b) => b.admit(maxDoc));
budgetCheck("rawBytesOverLimit", "DOCUMENT_BYTES", (b) =>
  b.admit(Buffer.alloc(maxDoc.length + 1)),
);
budgetCheck("aggregateBytesAtLimit", "PASS", (b) => {
  for (let i = 0; i < 8; i++) b.admit(maxDoc);
});
budgetCheck("aggregateBytesOverLimit", "TOTAL_BYTES", (b) => {
  for (let i = 0; i < 9; i++) b.admit(maxDoc);
});
budgetCheck("documentsAtLimit", "PASS", (b) => {
  for (let i = 0; i < 32; i++) b.admit(raw(true));
});
budgetCheck("documentsOverLimit", "DOCUMENTS", (b) => {
  for (let i = 0; i < 33; i++) b.admit(raw(true));
});
budgetCheck("valueNodesAtLimit", "PASS", (b) =>
  b.inspect(Array(limits.nodes - 1).fill(null)),
);
budgetCheck("valueNodesOverLimit", "NODES", (b) =>
  b.inspect(Array(limits.nodes).fill(null)),
);
budgetCheck("refEdgesAtLimit", "PASS", (b) =>
  b.inspect(
    Array.from({ length: limits.refs }, () => ({ $ref: "#/Synthetic" })),
  ),
);
budgetCheck("refEdgesOverLimit", "REF_EDGES", (b) =>
  b.inspect(
    Array.from({ length: limits.refs + 1 }, () => ({ $ref: "#/Synthetic" })),
  ),
);
const directChain = (length) =>
  Array.from({ length }, (_, i) => ({ $ref: `#/${i + 1}` }));
budgetCheck("directHopsAtLimit", "PASS", (b) =>
  referenceGate(b.inspect(directChain(limits.nonSchemaHops)).references),
);
budgetCheck("directHopsOverLimit", "DIRECT_REF_HOPS", (b) =>
  referenceGate(b.inspect(directChain(limits.nonSchemaHops + 1)).references),
);
const projectionChecks = {};
const nested = (depth) => {
  let value = -0;
  for (let i = 0; i < depth; i++) value = [value];
  return value;
};
for (const [name, value, expected] of [
  ["depthAtLimit", nested(limits.depth), null],
  ["depthOverLimit", nested(limits.depth + 1), "DEPTH"],
  ["nodesAtLimit", Array(limits.nodes - 1).fill(null), null],
  ["nodesOverLimit", Array(limits.nodes).fill(null), "NODES"],
]) {
  let calls = 0;
  const result = rejectCode(() => validateProjected(value, () => calls++));
  assert.equal(result, expected, name);
  assert.equal(calls, expected ? 0 : 1, name);
  projectionChecks[name] = { result: result ?? "PASS", validationCalls: calls };
}
const invalid = v31();
invalid.paths["/invalid"] = {
  get: {
    ...v3op("invalid"),
    parameters: Array.from({ length: 300 }, (_, i) => ({
      name: `synthetic${i}`,
      in: "invalid",
    })),
  },
};
const invalidParsed = decode(raw(invalid), "json", decoder);
policyGate(invalidParsed);
const { ok: invalidAccepted, diagnostics: diagnosticCap } =
  observeProjectedValidation(invalidParsed.value, (input) =>
    packages.validator.validate(input),
  );
assert.equal(invalidAccepted, false);
assert(diagnosticCap.count > limits.diagnostics);
assert.equal(diagnosticCap.entries.length, limits.diagnostics);
assert(diagnosticCap.truncated);

console.log(
  JSON.stringify({
    jsonDecoder: "@frontspan/core/strict-json",
    limits,
    matrix,
    cases,
    projectionChecks,
    upgrades,
    yamlProbes,
    jsonProbes,
    budgetChecks,
    diagnosticCap: {
      rejected: !invalidAccepted,
      produced: diagnosticCap.count,
      returned: diagnosticCap.entries.length,
      truncated: diagnosticCap.truncated,
    },
  }),
);
