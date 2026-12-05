import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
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
import { URL } from "node:url";
import { loadConfig, loadEffectiveConfig } from "@frontspan/core/config";
import { expect, test, vi } from "vitest";
import { normalize } from "../../src/normalize/index.js";
import { importSwaggerOffline } from "../../src/resolve/index.js";
import { select } from "../../src/select/index.js";
import { expectCatalogSelection } from "./catalog-golden.js";

const resourceId = "catalog-order";
const contracts = new URL(
  "../../../../fixtures/contracts/catalog-order/",
  import.meta.url,
);
const projectFile = "frontspan.config.json";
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

const runtimeContracts = new URL(
  "../../../../fixtures/contracts/sprint-3-direct/",
  import.meta.url,
);
const runtimeEndpoints = [
  {
    id: "widgets.read-widget",
    domain: "widgets",
    name: "readWidget",
    source: { method: "GET", path: "/widgets/{id}" },
    query: { kind: "query" },
  },
  {
    id: "widgets.create-widget",
    domain: "widgets",
    name: "createWidget",
    source: { method: "POST", path: "/widgets" },
    query: { kind: "mutation" },
  },
  {
    id: "widgets.archive-widget",
    domain: "widgets",
    name: "archiveWidget",
    source: { method: "POST", path: "/widgets/archive" },
    response: { kind: "empty" },
    query: { kind: "mutation" },
  },
];

function workerAvailable() {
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

function write(root, file, contents) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, { flag: "wx" });
}

function snapshot(directory, prefix = "") {
  return readdirSync(directory, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .flatMap((entry) => {
      const path = join(directory, entry.name);
      const name = prefix + entry.name;
      const stat = lstatSync(path);
      return entry.isDirectory()
        ? [[name + "/", stat.mtimeMs], ...snapshot(path, name + "/")]
        : [
            [
              name,
              createHash("sha256").update(readFileSync(path)).digest("hex"),
              stat.mtimeMs,
            ],
          ];
    });
}

function reordered(value) {
  if (Array.isArray(value)) return value.map(reordered);
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([key, child]) => [key, reordered(child)]),
    );
  return value;
}

function stageProject(root, variant) {
  const runtime = variant.startsWith("eligible-");
  const format = variant.endsWith("yaml") ? "yaml" : "json";
  const name = `swagger-2.0.${format}`;
  const file = `contracts/${name}`;
  let bytes = readFileSync(
    new URL(name, runtime ? runtimeContracts : contracts),
  );
  if (
    [
      "reordered",
      "invalid-document",
      "empty-success",
      "eligible-annotated-json",
    ].includes(variant)
  ) {
    const document = JSON.parse(bytes.toString("utf8"));
    if (variant === "invalid-document") delete document.info;
    if (variant === "eligible-annotated-json")
      document.definitions.Widget.description =
        "Synthetic annotation must not be pinned or emitted by replay.";
    if (variant === "empty-success")
      delete document.paths["/catalog/items/{itemId}"].get.responses["200"]
        .schema;
    bytes = JSON.stringify(
      variant === "reordered" ? reordered(document) : document,
    );
  }
  write(root, file, bytes);
  const put = (path, value) => write(root, path, JSON.stringify(value));
  put(
    projectFile,
    variant === "invalid-config"
      ? { schemaVersion: 1 }
      : {
          schemaVersion: 1,
          project: { name: "synthetic-integration" },
          ...(runtime
            ? { modules: { codegen: true, query: true, validation: true } }
            : {}),
        },
  );
  put("frontspan/resources/catalog.json", {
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
  for (const [index, row] of (runtime
    ? runtimeEndpoints
    : endpoints
  ).entries()) {
    put(
      runtime
        ? `frontspan/endpoints/widgets/${row.id.split(".")[1]}.json`
        : index === 0
          ? "frontspan/endpoints/catalog/get-item.json"
          : "frontspan/endpoints/orders/create.json",
      {
        schemaVersion: 1,
        resourceId,
        execution: { mode: "direct" },
        response: { kind: "data" },
        query: { kind: "none" },
        ...row,
        ...(variant === "collision" && index === 1
          ? { id: "catalog.create", name: "getITEM", domain: "catalog" }
          : {}),
      },
    );
  }
  return join(root, file);
}

// No parser objects, effective policy registry, credentials, or local path cross
// the private test boundary. Error envelopes report only stable diagnostic fields.
const refused = (stage, { diagnostics }) => ({
  ok: false,
  stage,
  diagnostics: diagnostics.map(({ code, phase, severity }) => ({
    code,
    phase,
    severity,
  })),
});

async function bridge(root, authorization, checkGolden, runtime) {
  const authored = await loadConfig(root);
  if (!authored.ok) return refused("config", authored);
  const effective = await loadEffectiveConfig(root, { evidence: [] });
  if (!effective.ok) return refused("config", effective);
  const resource = authored.config.resources.find(
    ({ value }) => value.id === resourceId,
  )?.value;
  if (
    resource?.contract.kind !== "file" ||
    resolve(root, resource.contract.path) !== authorization
  ) {
    return refused("authorize", {
      diagnostics: [
        { code: "TEST_ROOT_NOT_AUTHORIZED", phase: "load", severity: "error" },
      ],
    });
  }
  const imported = importSwaggerOffline({
    resourceId,
    rootFile: authorization,
    allowedRoots: [],
  });
  if (!imported.ok) return refused("import", imported);
  if (runtime) {
    // Confirm the test authority's reviewed root assertion against the original
    // decoded fixture. This fact is not recoverable from selected IR alone.
    const original =
      imported.value.documents[imported.value.rootDocumentId].json;
    expect(original.basePath).toBe("/");
    expect(original).not.toHaveProperty("security");
  }
  const normalized = normalize(imported.value);
  if (!normalized.ok) return refused("normalize", normalized);
  const intents = authored.config.endpoints
    .filter(({ value }) => value.resourceId === resourceId)
    .map(({ value }) => {
      const policy = effective.config.endpoints.find(
        ({ id }) => id === value.id,
      );
      expect(policy).toMatchObject({
        id: value.id,
        executionMode: value.execution.mode,
      });
      const { id, domain, name, source, execution, response } = value;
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
  const { catalog, operationFindings } = normalized.value;
  const selected = select(catalog, intents, operationFindings);
  if (!selected.ok) return refused("select", selected);
  expect([
    ...imported.diagnostics,
    ...normalized.diagnostics,
    ...selected.diagnostics,
  ]).toEqual([]);
  if (checkGolden)
    expectCatalogSelection({ input: imported.value, ir: selected.value });
  const includeSnapshot =
    process.env.FRONTSPAN_S4_SNAPSHOT_BRIDGE === "1" && runtime;
  const snapshot = includeSnapshot
    ? {
        snapshotVersion: 1,
        irVersion: 1,
        basePath:
          imported.value.documents[imported.value.rootDocumentId].json
            .basePath ?? "/",
        source: catalog.sources[resourceId],
        schemas: Object.fromEntries(
          Object.entries(catalog.schemas).map(([id, original]) => {
            const schema = { ...original };
            delete schema.title;
            delete schema.description;
            return [id, schema];
          }),
        ),
        blockedOperations: [
          ...new Set(operationFindings.map(({ operationId }) => operationId)),
        ].sort(),
        endpoints: selected.value.endpoints,
      }
    : undefined;
  return {
    ok: true,
    value: {
      ir: selected.value,
      generatedRoot: authored.config.paths.generated,
      ...(snapshot === undefined ? {} : { snapshot }),
    },
  };
}

// Run only when the fixed codegen test driver calls this same-package adapter.
test.skipIf(process.env.FRONTSPAN_S3_CODEGEN_BRIDGE !== "1")(
  "exports the reviewed synthetic selected IR to the codegen replay",
  { timeout: 20_000 },
  async () => {
    const fetch = vi.fn(() => {
      throw new Error("Unexpected network request.");
    });
    vi.stubGlobal("fetch", fetch);
    try {
      const ready = workerAvailable();
      const matrix = ready
        ? [
            "json",
            "yaml",
            "reordered",
            "eligible-json",
            "eligible-yaml",
            "invalid-config",
            "invalid-document",
            "wrong-authority",
            "collision",
            "empty-success",
          ]
        : ["unavailable"];
      if (ready && process.env.FRONTSPAN_S4_SNAPSHOT_BRIDGE === "1")
        matrix.push("eligible-annotated-json");
      const rows = {};
      for (const variant of matrix) {
        const root = realpathSync.native(
          mkdtempSync(join(tmpdir(), "frontspan-s3-import-")),
        );
        try {
          const source = stageProject(root, variant);
          const before = snapshot(root);
          const value = await bridge(
            root,
            variant === "wrong-authority" ? `${source}.other` : source,
            ["json", "yaml", "reordered"].includes(variant),
            variant.startsWith("eligible-"),
          );
          expect(snapshot(root)).toEqual(before);
          expect(JSON.stringify(value)).not.toContain(root);
          rows[variant] = value;
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
      expect(fetch).not.toHaveBeenCalled();
      // The driver's private spool is separate from every authored project.
      const output = process.env.FRONTSPAN_S3_CODEGEN_BRIDGE_FILE;
      if (!output) throw new Error("Missing test driver destination.");
      writeFileSync(output, JSON.stringify(rows), { flag: "wx", mode: 0o600 });
    } finally {
      vi.unstubAllGlobals();
    }
  },
);
