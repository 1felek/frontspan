import { spawnSync } from "node:child_process";
import { log } from "node:console";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { loadConfig, loadEffectiveConfig } from "@frontspan/core/config";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { normalize } from "../../src/normalize/index.js";
import { importSwaggerOffline } from "../../src/resolve/index.js";
import { select } from "../../src/select/index.js";
import { selectRuntimeSwagger } from "../../src/select/runtime.js";
import { expectCatalogSelection } from "./catalog-golden.js";

const corpus = fileURLToPath(
  new URL("../../../../fixtures/contracts/", import.meta.url),
);
const resourceId = "catalog-order";
const configFile = "frontspan.config.json";
const resourceFile = "frontspan/resources/catalog.json";
const getFile = "frontspan/endpoints/catalog/get-item.json";
const postFile = "frontspan/endpoints/orders/create.json";
const endpoints = [
  {
    id: "catalog.get-item",
    domain: "catalog",
    name: "getItem",
    source: { method: "GET", path: "/catalog/items/{itemId}" },
  },
  {
    id: "orders.create",
    domain: "orders",
    name: "createOrder",
    source: { method: "POST", path: "/orders" },
  },
];

function canRunWorker() {
  if (process.platform !== "darwin") return false;
  const probe = spawnSync(
    "/usr/bin/sandbox-exec",
    [
      "-p",
      "(version 1) (allow default) (deny network*) (deny file-write*)",
      "/usr/bin/true",
    ],
    { encoding: "utf8", timeout: 2_000 },
  );
  if (probe.status === 0) return true;
  if (
    ["ENOENT", "EACCES", "EPERM"].includes(probe.error?.code) ||
    /sandbox_apply: (?:Operation not permitted|Permission denied)/u.test(
      probe.stderr ?? "",
    )
  )
    return false;
  throw new Error("macOS sandbox capability probe failed unexpectedly.");
}

const ready = canRunWorker();
let root;
const digest = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const put = (path, value) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), JSON.stringify(value));
};
const valid = (paths) => ({
  swagger: "2.0",
  info: { title: "Synthetic", version: "1" },
  produces: ["application/json"],
  paths,
});
function endpoint(file, row) {
  put(file, {
    schemaVersion: 1,
    resourceId,
    execution: { mode: "direct" },
    response: { kind: "data" },
    query: { kind: "none" },
    ...row,
  });
}
function configuration(file) {
  put(configFile, {
    schemaVersion: 1,
    project: { name: "synthetic-integration" },
  });
  put(resourceFile, {
    schemaVersion: 1,
    id: resourceId,
    kind: "http",
    contract: { kind: "file", path: file },
    upstream: { baseUrl: { kind: "env", name: "SYNTHETIC_UPSTREAM_URL" } },
    direct: {
      allowed: true,
      publicBaseUrl: { kind: "literal", value: "https://example.invalid" },
    },
  });
  endpoint(getFile, endpoints[0]);
  endpoint(postFile, endpoints[1]);
}
function fromCorpus(file) {
  const destination = "contracts/" + file.split("/").at(-1);
  configuration(destination);
  copyFileSync(join(corpus, file), join(root, destination));
  return destination;
}
function tree(directory, label = "") {
  return readdirSync(directory)
    .sort()
    .flatMap((name) => {
      const path = join(directory, name);
      const id = label + name;
      const stat = lstatSync(path);
      return stat.isDirectory()
        ? [[id + "/"], ...tree(path, id + "/")]
        : [[id, digest(readFileSync(path)), stat.mtimeMs]];
    });
}

// Test-only composition: no public entry point, implicit roots, validator stub,
// credentials, runtime policy enforcement, or generated file output.
async function exercise(authorizedPath, allowedRoots = []) {
  const authored = await loadConfig(root);
  if (!authored.ok) return authored;
  const effective = await loadEffectiveConfig(root, { evidence: [] });
  if (!effective.ok) return effective;
  const resource = authored.config.resources.find(
    ({ value }) => value.id === resourceId,
  )?.value;
  if (
    resource?.contract.kind !== "file" ||
    resolve(root, resource.contract.path) !== authorizedPath
  ) {
    return {
      ok: false,
      diagnostics: [
        { code: "TEST_ROOT_NOT_AUTHORIZED", phase: "load", severity: "error" },
      ],
    };
  }
  const intents = authored.config.endpoints
    .filter(({ value }) => value.resourceId === resourceId)
    .map(({ value }) => {
      const policy = effective.config.endpoints.find(
        ({ id }) => id === value.id,
      );
      if (!policy || policy.executionMode !== value.execution.mode)
        throw new Error("Fixture policy was not validated.");
      const { id, domain, name, source, execution, response } = value;
      // This fixture registry is keyed by the validated effective endpoint ID.
      return {
        id,
        domain,
        name,
        resourceId,
        source,
        execution,
        response,
        query: value.query ?? { kind: "none" },
        policyRef: policy.id,
      };
    });
  const imported = importSwaggerOffline({
    resourceId,
    rootFile: authorizedPath,
    allowedRoots,
  });
  if (!imported.ok) return imported;
  const normalized = normalize(imported.value);
  if (!normalized.ok) return normalized;
  const selected = select(
    normalized.value.catalog,
    intents,
    normalized.value.operationFindings,
  );
  if (!selected.ok) return selected;
  return {
    ok: true,
    input: imported.value,
    catalog: normalized.value.catalog,
    effective: effective.config,
    operationFindings: normalized.value.operationFindings,
    ir: selected.value,
    diagnostics: [
      ...imported.diagnostics,
      ...normalized.diagnostics,
      ...selected.diagnostics,
    ],
  };
}

async function repeat(file, roots = []) {
  const before = tree(root);
  const first = await exercise(join(root, file), roots);
  const second = await exercise(join(root, file), roots);
  expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  expect(tree(root)).toEqual(before);
  expect(JSON.stringify(first)).not.toContain(root);
  return first;
}
function blocked(result, code, phase) {
  expect(result).toEqual({
    ok: false,
    diagnostics: [expect.objectContaining({ code, phase, severity: "error" })],
  });
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "frontspan-s2-gate-")));
  mkdirSync(join(root, "contracts"));
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("Unexpected network request.");
    }),
  );
});
afterEach(() => {
  try {
    expect(globalThis.fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
  }
});

test("stops on invalid config before an import can be selected", async () => {
  const file = fromCorpus("catalog-order/swagger-2.0.json");
  put(configFile, { schemaVersion: 1 });
  blocked(await repeat(file), "CFG_SCHEMA_INVALID", "config");
});

test("config cannot grant a different source", async () => {
  const file = fromCorpus("catalog-order/swagger-2.0.json");
  blocked(await repeat(file + ".other"), "TEST_ROOT_NOT_AUTHORIZED", "load");
});

test.skipIf(ready)(
  "fails closed on hosts without the reviewed worker profile",
  async () => {
    const file = fromCorpus("catalog-order/swagger-2.0.json");
    blocked(await repeat(file), "OAS_VALIDATOR_UNAVAILABLE", "parse");
  },
);

const pilot = new URL(
  "../../../../scripts/first-generation-local/fixture/frontspan/",
  import.meta.url,
);
const widgetBytes = readFileSync(
  new URL("contracts/widgets.swagger.json", pilot),
);
const widgetEndpoint = {
  ...JSON.parse(readFileSync(new URL("endpoints/widgets/read.json", pilot))),
  execution: { mode: "direct" },
  policies: { validation: "strict", retries: 0 },
};

test("selects the explicit runtime root only through the pinned sandbox", () => {
  // The Codegen integration driver supplies its isolated copy of these same
  // synthetic bytes. Never take a pin, selection or worker from the environment.
  const local = join(root, "contracts/widgets.swagger.json");
  writeFileSync(local, widgetBytes);
  const bridge = process.env.FRONTSPAN_A3_WIDGET_FILE;
  const selected = selectRuntimeSwagger(
    bridge ?? local,
    digest(widgetBytes),
    widgetEndpoint,
  );
  if (ready) {
    expect(selected?.originalBasePath).toBe("/");
    expect(selected.rawDigest).toBe(digest(widgetBytes));
    expect(Object.keys(selected.selectedIR.endpoints)).toEqual([
      "widgets.read",
    ]);
    expect(selected.selectedIR.endpoints["widgets.read"].execution).toEqual({
      mode: "direct",
    });
  } else expect(selected).toBeUndefined();
  if (bridge) log("A3_WIDGET " + JSON.stringify(selected ?? null));
});

describe.skipIf(!ready)("real production-import gate on macOS", () => {
  test.each([undefined, null, "", "/v2", 42])(
    "rejects an absent or invalid original basePath %j",
    (basePath) => {
      const file = join(root, "contracts/widgets.swagger.json");
      const text = JSON.stringify({ ...JSON.parse(widgetBytes), basePath });
      writeFileSync(file, text);
      expect(
        selectRuntimeSwagger(file, digest(text), widgetEndpoint),
      ).toBeUndefined();
    },
  );
  test("rejects raw substitution, duplicate root declarations and changed selection", () => {
    const file = join(root, "contracts/widgets.swagger.json");
    writeFileSync(file, widgetBytes);
    expect(
      selectRuntimeSwagger(file, digest("different"), widgetEndpoint),
    ).toBeUndefined();
    expect(
      selectRuntimeSwagger(file, digest(widgetBytes), {
        ...widgetEndpoint,
        source: { method: "GET", path: "/unrelated" },
      }),
    ).toBeUndefined();
    const duplicate = widgetBytes.toString().replace("{", '{"basePath":"/",');
    writeFileSync(file, duplicate);
    expect(
      selectRuntimeSwagger(file, digest(duplicate), widgetEndpoint),
    ).toBeUndefined();
  });
  test(
    "replays equivalent Swagger JSON and YAML twice through config and selected IR",
    { timeout: 12_000 },
    async () => {
      const results = [];
      for (const format of ["json", "yaml"]) {
        const file = fromCorpus(`catalog-order/swagger-2.0.${format}`);
        const result = await repeat(file);
        expect(result.ok).toBe(true);
        expect(result.diagnostics).toEqual([]);
        expectCatalogSelection(result);
        expect(
          Object.keys(result.catalog.sources[resourceId].operations).sort(),
        ).toEqual(
          [
            ["GET", "/catalog/items/{itemId}"],
            ["GET", "/internal/audit"],
            ["POST", "/orders"],
          ]
            .map(([method, path]) => JSON.stringify([resourceId, method, path]))
            .sort(),
        );
        expect(result.operationFindings).toEqual([]);
        for (const exposed of Object.values(result.ir.endpoints)) {
          expect(
            result.effective.endpoints.find(
              (item) => item.id === exposed.policyRef,
            ),
          ).toMatchObject({
            id: exposed.id,
            resourceId,
            executionMode: exposed.execution.mode,
          });
        }
        expect(Object.keys(result.catalog.schemas)).toHaveLength(27);
        expect(result.input.refs).toHaveLength(11);
        const { documentDigest, ...source } = result.ir.sources[resourceId];
        expect(documentDigest).toBe(digest(readFileSync(join(root, file))));
        const { documentDigest: _raw, ...catalogSource } =
          result.catalog.sources[resourceId];
        expect(_raw).toBe(documentDigest);
        const { json } = result.input.documents.root;
        const { documents: _documents, ...inputGraph } = result.input;
        expect(Object.keys(_documents)).toEqual(["root"]);
        results.push({
          documentDigest,
          semantics: {
            inputGraph,
            json,
            source,
            catalogSource,
            catalogSchemas: result.catalog.schemas,
            effective: result.effective,
            operationFindings: result.operationFindings,
            diagnostics: result.diagnostics,
            endpoints: result.ir.endpoints,
            schemas: result.ir.schemas,
          },
        });
      }
      expect(results[0].documentDigest).not.toBe(results[1].documentDigest);
      expect(results[0].semantics).toEqual(results[1].semantics);
      if (process.env.FRONTSPAN_PRINT_S2_REPLAY === "1") {
        log(`FRONTSPAN_S2_REPLAY ${digest(JSON.stringify(results))}`);
      }
    },
  );

  test.each([
    "catalog-order/openapi-3.0.json",
    "catalog-order/openapi-3.0.yaml",
    "catalog-order/openapi-3.1.json",
    "catalog-order/openapi-3.1.yaml",
    "edge-cases/unsupported-dialect.openapi-3.2.json",
  ])("rejects unsupported dialect: %s", async (fixture) => {
    blocked(
      await repeat(fromCorpus(fixture)),
      "OAS_UNSUPPORTED_DIALECT",
      "parse",
    );
  });

  const file = "contracts/synthetic.json";
  test("rejects an invalid original before selection", async () => {
    configuration(file);
    put(file, valid({ "/items": { get: { responses: { 200: {} } } } }));
    blocked(await repeat(file), "OAS_ORIGINAL_INVALID", "parse");
  });

  test("separates local authorization and reference resolution from structural validation", async () => {
    configuration(file);
    rmSync(join(root, postFile));
    endpoint(getFile, {
      ...endpoints[0],
      source: { method: "GET", path: "/items" },
    });
    put(
      file,
      valid({
        "/items": {
          get: {
            responses: {
              200: {
                description: "Synthetic",
                schema: { $ref: "./model.json" },
              },
            },
          },
        },
      }),
    );
    put("contracts/model.json", { type: "string" });
    blocked(await repeat(file), "REF_FORBIDDEN", "resolve");
    const allowed = [{ id: "fixtures", directory: join(root, "contracts") }];
    const granted = await repeat(file, allowed);
    expect(granted.ok, JSON.stringify(granted.diagnostics)).toBe(true);
    expect(granted).toMatchObject({
      ok: true,
      input: {
        refs: [
          { toDocumentId: '["local","fixtures","model.json"]', toPointer: "" },
        ],
      },
    });
    put(
      file,
      valid({
        "/items": {
          get: {
            responses: {
              200: {
                description: "Synthetic",
                schema: { $ref: "#/definitions/Missing" },
              },
            },
          },
        },
      }),
    );
    blocked(await repeat(file), "REF_UNRESOLVED", "resolve");
  });

  test("rejects a structurally admitted route collision during normalization", async () => {
    configuration(file);
    const entry = (name) => ({
      get: {
        operationId: `lookup_${name}`,
        parameters: [{ name, in: "path", required: true, type: "string" }],
        responses: { 200: { description: "Synthetic" } },
      },
    });
    put(
      file,
      valid({ "/items/{id}": entry("id"), "/items/{name}": entry("name") }),
    );
    blocked(await repeat(file), "IR_ROUTE_COLLISION", "normalize");
  });

  test("rejects an authored endpoint absent from the valid selected source", async () => {
    const fixture = fromCorpus("catalog-order/swagger-2.0.json");
    endpoint(getFile, {
      ...endpoints[0],
      source: { method: "GET", path: "/missing" },
    });
    blocked(await repeat(fixture), "IR_OPERATION_NOT_FOUND", "select");
  });

  test("threads deferred multipart findings into selection, without partial IR", async () => {
    const fixture = fromCorpus("edge-cases/form-data.swagger-2.0.json");
    rmSync(join(root, getFile));
    endpoint(postFile, {
      ...endpoints[1],
      source: { method: "POST", path: "/documents" },
      response: { kind: "binary" },
    });
    blocked(await repeat(fixture), "IR_UNSUPPORTED_OPERATION", "select");
  });
});
