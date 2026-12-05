import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

export const resource = "sync-fixture";
export const hash = (data) =>
  `sha256:${createHash("sha256").update(data).digest("hex")}`;
// Independent serializer over the fixture's small JSON vocabulary.
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
    .join(",")}}`;
}
export const bytes = (value) => Buffer.from(`${canonical(value)}\n`);
const origin = (pointer) => ({
  resourceId: resource,
  documentId: "root",
  pointer,
  sourceVersion: "2.0",
});
const id = (pointer) => JSON.stringify([resource, "root", pointer]);
export const tree = id("/definitions/TreeNode");
export const branch = id("/definitions/Branch");
export const state = id("/definitions/State");
export const widget = id("/definitions/Widget");
export const audit = id("/definitions/Audit");
const node = (identifier, fields) => [
  identifier,
  { id: identifier, origin: origin(JSON.parse(identifier)[2]), ...fields },
];
const opId = (method, path) => JSON.stringify([resource, method, path]);
const media = (schema) => [{ contentType: "application/json", schema }];
const response = (schema) => ({
  status: schema ? "200" : "204",
  media: schema ? media(schema) : [],
  headers: {},
});
export const read = opId("GET", "/trees");
export const auditRead = opId("GET", "/audit");
export function operation(method, path, input, output) {
  return {
    id: opId(method, path),
    method,
    path,
    tags: [],
    origin: origin(
      `/paths/${path.replaceAll("/", "~1")}/${method.toLowerCase()}`,
    ),
    parameters: [],
    ...(input && { request: { required: true, media: media(input) } }),
    responses: [response(output)],
    security: [],
  };
}
const endpoint = (key, op, name) => ({
  id: key,
  domain: key.split(".")[0],
  name,
  source: { resourceId: resource, operationId: op.id },
  execution: { mode: "direct" },
  parameters: [],
  ...(op.request && { request: op.request }),
  success: op.responses,
  errors: [],
  responseKind: op.responses[0].media.length ? "data" : "empty",
  query: { kind: "none" },
  policyRef: key,
});
export const path = (file) => `src/generated/${file}.ts`;
const file = (key, kind, owners, dependencies, content) => ({
  path: path(key),
  kind,
  owners,
  dependencies: dependencies.map(path),
  content,
  digest: hash(content),
});
const typeFile = (key, endpoint, dependencies, content) =>
  file(key, "types", [["endpoint", endpoint]], dependencies, content);
const barrel = (key, domain, dependencies, content) =>
  file(key, "barrel", [["domain", domain]], dependencies, content);

export function fixture() {
  const catalogRead = operation("GET", "/trees", undefined, tree);
  const librarySave = operation("POST", "/save", branch);
  const widgetsRead = operation("GET", "/widgets", undefined, widget);
  const auditOp = operation("GET", "/audit", undefined, audit);
  return {
    snapshot: {
      snapshotVersion: 1,
      irVersion: 1,
      basePath: "/",
      blockedOperations: [],
      source: {
        id: resource,
        resourceId: resource,
        kind: "openapi",
        version: "2.0",
        documentDigest: hash("fixture source bytes"),
        securitySchemes: {},
        operations: Object.fromEntries(
          [catalogRead, librarySave, widgetsRead, auditOp].map((op) => [
            op.id,
            op,
          ]),
        ),
      },
      schemas: Object.fromEntries([
        node(tree, {
          types: ["object"],
          properties: { state, branch },
          required: ["state"],
          additionalProperties: false,
        }),
        node(branch, {
          types: ["object"],
          properties: { node: tree },
          required: ["node"],
          additionalProperties: false,
        }),
        node(state, { types: ["string"], enum: ["draft"] }),
        node(widget, { types: ["string"], enum: ["small"] }),
        node(audit, { types: ["string"], enum: ["internal"] }),
      ]),
      endpoints: {
        "catalog.read": endpoint("catalog.read", catalogRead, "readTree"),
        "library.save": endpoint("library.save", librarySave, "saveTree"),
        "widgets.read": endpoint("widgets.read", widgetsRead, "readWidget"),
      },
    },
    artifacts: [
      barrel(
        "catalog/index",
        "catalog",
        ["catalog/types"],
        'export type { TreeResult } from "./types.js";\n',
      ),
      typeFile(
        "catalog/types",
        "catalog.read",
        ["shared/types"],
        'export type TreeResult = import("../shared/types.js").TreeNode;\n',
      ),
      barrel(
        "index",
        "catalog",
        ["catalog/index", "library/index", "widgets/index"],
        'export * as catalog from "./catalog/index.js";\nexport * as library from "./library/index.js";\nexport * as widgets from "./widgets/index.js";\n',
      ),
      barrel(
        "library/index",
        "library",
        ["library/types"],
        'export type { TreeInput } from "./types.js";\n',
      ),
      typeFile(
        "library/types",
        "library.save",
        ["shared/types"],
        'export type TreeInput = import("../shared/types.js").Branch;\n',
      ),
      file(
        "shared/types",
        "types",
        [
          ["schema", branch],
          ["schema", tree],
        ],
        [],
        'export type TreeNode = { state: "draft"; branch?: Branch };\nexport type Branch = { node: TreeNode };\n',
      ),
      barrel(
        "widgets/index",
        "widgets",
        ["widgets/types"],
        'export type { Widget } from "./types.js";\n',
      ),
      typeFile(
        "widgets/types",
        "widgets.read",
        [],
        'export type Widget = "small";\n',
      ),
    ],
    contextDigest: hash("verified fixture settings"),
  };
}

export function changeText(input, key, edit) {
  const value = input.artifacts.find((file) => file.path === path(key));
  value.content = edit(value.content);
  value.digest = hash(value.content);
}

export function recursiveCandidate() {
  const candidate = fixture();
  candidate.snapshot.schemas[state].enum.push("live");
  changeText(candidate, "shared/types", (text) =>
    text.replace('"draft"', '"draft" | "live"'),
  );
  return candidate;
}

// Hand-authored lock projection; never obtain pins from the comparator or lock codec.
export function lockFixture({ snapshot, artifacts, contextDigest }) {
  const { documentDigest, ...source } = snapshot.source;
  const { irVersion, basePath, schemas, blockedOperations } = snapshot;
  const projection = {
    "catalog.read": [branch, state, tree],
    "library.save": [branch, state, tree],
    "widgets.read": [widget],
  };
  return {
    lockVersion: 1,
    irVersion: 1,
    configSchemaVersion: 1,
    toolchain: {
      emitter: "0.0.0",
      formatter: "3.10.1",
      frontspan: "0.0.0",
      parser: "1.18.1",
    },
    generationInputDigest: contextDigest,
    policyDigest: hash("synthetic policy"),
    resources: {
      [resource]: {
        sourceVersion: "2.0",
        rawDigest: documentDigest,
        snapshotDigest: hash(bytes(snapshot)),
        sourceDigest: hash(
          canonical({
            irVersion,
            source,
            basePath,
            schemas,
            blockedOperations,
          }),
        ),
      },
    },
    endpoints: Object.fromEntries(
      Object.entries(snapshot.endpoints).map(([key, endpoint]) => [
        key,
        {
          sourceOperationId: endpoint.source.operationId,
          exposedDigest: hash(
            canonical({
              irVersion,
              endpoint,
              schemas: Object.fromEntries(
                projection[key].map((id) => [id, schemas[id]]),
              ),
            }),
          ),
        },
      ]),
    ),
    artifacts: Object.fromEntries(
      artifacts.map(({ path, kind, owners, digest }) => [
        path,
        { kind, owners, digest },
      ]),
    ),
  };
}
