import { Buffer } from "node:buffer";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig, loadEffectiveConfig } from "@frontspan/core/config";
import { expect, it } from "vitest";
import { planDirectServices } from "../../src/plan/index.js";
import { planSchemaGeneration } from "../../src/plan/schemas.js";
import { renderQueryGeneration } from "../../src/query/index.js";
import {
  baselineLockPath,
  snapshotPath,
} from "../../src/sync/baseline-lock.js";
import {
  prepareFirstGeneration,
  projectFirstGenerationSnapshot,
} from "../../src/sync/first-generation.js";
import { regeneratePinned } from "../../src/sync/regenerate.js";
import {
  checkOfflineSync,
  offlineReplayPins,
} from "../../src/sync/workflow.js";
import { create, snapshot, withProject } from "./ownership-fixture.mjs";
import {
  bytes,
  canonical,
  digest,
  endpoint,
  fixture,
  op,
  pass,
  resource,
} from "./snapshot-fixture.mjs";

function input(mode = "direct") {
  const snapshot = fixture();
  const { source, endpoints, schemas, blockedOperations, basePath } = snapshot;
  endpoints[endpoint].query = { kind: "none" };
  endpoints[endpoint].execution = { mode };
  const selectedIR = {
    irVersion: 1,
    sources: {
      [resource]: { ...source, operations: { [op]: source.operations[op] } },
    },
    endpoints: { ...endpoints },
    schemas: Object.fromEntries(
      Object.entries(schemas).filter(([, node]) => !node.unsupported),
    ),
  };
  const snapshotBytes = bytes(snapshot);
  return {
    resourceId: resource,
    basePath,
    catalog: { sources: { [resource]: source }, schemas },
    operationFindings: [...blockedOperations, ...blockedOperations].map(
      (operationId) => ({ operationId }),
    ),
    selectedIR,
    endpoint: {
      schemaVersion: 1,
      id: endpoint,
      resourceId: resource,
      source: { method: "GET", path: "/items" },
      domain: "catalog",
      name: "readItems",
      execution: { mode },
      response: { kind: "data" },
      query: { kind: "none" },
    },
    contractPath: "frontspan/contracts/catalog.swagger.json",
    rawDigest: source.documentDigest,
    snapshotBytes,
    snapshotDigest: digest(snapshotBytes),
    settings: {
      generatedRoot: "src/generated",
      configDigest: digest("effective config"),
      policyDigest: digest("base policy"),
      toolchain: {
        frontspan: "0.0.0",
        parser: "1.18.1",
        emitter: "0.0.0",
        formatter: "3.10.1",
      },
      profile: { mode: "types" },
    },
  };
}

it.each(["direct", "types-only"])(
  "projects exact %s fixture bytes and renders only the authorized selection from captured bytes",
  (mode) => {
    const supplied = input(mode);
    expect(Buffer.from(pass(projectFirstGenerationSnapshot(supplied)))).toEqual(
      supplied.snapshotBytes,
    );
    const generated = pass(prepareFirstGeneration(supplied));
    const { lockText, lockDigest, artifacts } = generated;
    expect(lockDigest).toBe(digest(lockText));
    const lock = JSON.parse(lockText);
    expect(lockText).toBe(`${canonical(lock)}\n`);
    expect(Object.keys(lock.endpoints)).toEqual([endpoint]);
    expect(lock.resources[resource]).toMatchObject({
      rawDigest: supplied.rawDigest,
      snapshotDigest: supplied.snapshotDigest,
    });
    expect(artifacts.map(({ path }) => path)).toEqual([
      "src/generated/catalog/index.ts",
      "src/generated/catalog/types.ts",
      "src/generated/index.ts",
    ]);
    expect(artifacts[1].content).toContain("ReadItemsInput");
    expect(artifacts.map(({ content }) => content).join("\n")).not.toMatch(
      /audit|Spare|service|queries/u,
    );
    const replay = pass(
      regeneratePinned(
        Buffer.from(lockText),
        new Map([[resource, supplied.snapshotBytes]]),
        supplied.settings,
      ),
    );
    expect(replay.artifacts).toEqual(artifacts);
    expect(replay.lockText).toBe(lockText);
    const copy = pass(prepareFirstGeneration(input(mode)));
    expect({ lockText: copy.lockText, artifacts: copy.artifacts }).toEqual({
      lockText,
      artifacts,
    });
  },
);

it.each([
  [
    "missing snapshot",
    (x) => {
      x.snapshotBytes = undefined;
    },
    "FIRST_SNAPSHOT_MISSING",
  ],
  [
    "pin mismatch before parsing",
    (x) => {
      x.snapshotBytes = Uint8Array.of(0xff);
    },
    "FIRST_SNAPSHOT_MISMATCH",
  ],
  [
    "different raw pin",
    (x) => {
      x.rawDigest = digest("wrong source");
    },
    "FIRST_SNAPSHOT_MISMATCH",
  ],
  [
    "different base path",
    (x) => {
      x.basePath = "/v2";
    },
    "FIRST_SNAPSHOT_MISMATCH",
  ],
  [
    "different unselected catalog",
    (x) => {
      x.operationFindings = [];
    },
    "FIRST_SNAPSHOT_MISMATCH",
  ],
  [
    "different authored source",
    (x) => {
      x.endpoint.source.path = "/different";
    },
    "FIRST_SELECTION_MISMATCH",
  ],
  [
    "different authored name",
    (x) => {
      x.endpoint.name = "other";
    },
    "FIRST_SELECTION_MISMATCH",
  ],
  [
    "different selected closure",
    (x) => {
      x.selectedIR.schemas = {};
    },
    "FIRST_SELECTION_MISMATCH",
  ],
  [
    "alternate profile",
    (x) => {
      x.settings.profile.mode = "schemas";
    },
    "FIRST_GENERATION_INVALID",
  ],
  [
    "matching pin for noncanonical bytes",
    (x) => {
      x.snapshotBytes = Buffer.concat([x.snapshotBytes, Buffer.from("\n")]);
      x.snapshotDigest = digest(x.snapshotBytes);
    },
    "SNAPSHOT_INVALID",
  ],
])("refuses %s without a lock or plan", (_, change, code) => {
  const supplied = input();
  change(supplied);
  const result = prepareFirstGeneration(supplied);
  expect(result).toMatchObject({ ok: false, diagnostics: [{ code }] });
  expect(result).not.toHaveProperty("value");
});

it("cannot plan runtime artifacts for a types-only endpoint", () => {
  const supplied = input("types-only");
  const generation = {
    ir: supplied.selectedIR,
    generatedRoot: supplied.settings.generatedRoot,
  };
  const authority = {
    admissions: new Map(),
    policyDigest: supplied.settings.policyDigest,
  };
  expect(planSchemaGeneration(generation)).toMatchObject({
    ok: false,
    diagnostics: [{ code: "GEN_SCHEMA_UNSUPPORTED" }],
  });
  expect(planDirectServices(generation, [endpoint], authority)).toMatchObject({
    ok: false,
    diagnostics: [{ code: "GEN_SERVICE_UNSUPPORTED" }],
  });
  expect(
    renderQueryGeneration(generation, [{ endpointId: endpoint }], authority),
  ).toMatchObject({
    ok: false,
    diagnostics: [{ code: "GEN_SERVICE_UNSUPPORTED" }],
  });
});

it("reuses the baseline-only check without opening Swagger or deriving acceptance from output", async () => {
  await withProject({ baselineText: "{}\n", old: [] }, async ({ root }) => {
    const supplied = input();
    const options = { evidence: [] };
    const putJson = (path, value) => create(root, path, bytes(value));
    await putJson("frontspan.config.json", {
      schemaVersion: 1,
      project: { name: "first-generation-fixture" },
      modules: { codegen: true },
    });
    await putJson(`frontspan/resources/${resource}.json`, {
      schemaVersion: 1,
      id: resource,
      kind: "http",
      contract: { kind: "file", path: supplied.contractPath },
      upstream: { baseUrl: { kind: "env", name: "SYNTHETIC_URL" } },
      direct: {
        allowed: true,
        publicBaseUrl: { kind: "literal", value: "https://example.invalid" },
      },
    });
    await putJson(
      `frontspan/endpoints/${resource}/read.json`,
      supplied.endpoint,
    );
    const authored = await loadConfig(root);
    const effective = await loadEffectiveConfig(root, options);
    expect(
      authored.ok && effective.ok,
      JSON.stringify(effective.diagnostics),
    ).toBe(true);
    Object.assign(
      supplied.settings,
      offlineReplayPins(authored.config, effective.config, options),
    );
    const { artifacts, lockText, lockDigest } = pass(
      prepareFirstGeneration(supplied),
    );
    await create(
      root,
      snapshotPath(resource, supplied.snapshotDigest),
      supplied.snapshotBytes,
    );
    for (const { path, content } of artifacts)
      await create(root, path, content);
    await writeFile(join(root, baselineLockPath), lockText);
    const before = await snapshot(root);

    expect(
      await checkOfflineSync({
        root,
        options,
        captureBaseline: () => undefined,
      }),
    ).toEqual({ ok: false, reason: "invalid-baseline" });
    const check = (expectedSelection) =>
      checkOfflineSync({
        root,
        options,
        expectedSelection,
        captureBaseline: () => ({
          lockBytes: Buffer.from(lockText),
          snapshots: new Map([[resource, supplied.snapshotBytes]]),
          settings: supplied.settings,
        }),
      });
    const exact = {
      id: endpoint,
      resourceId: resource,
      source: supplied.endpoint.source,
    };
    const clean = { ok: true, status: "clean", lockDigest };
    expect(await check()).toEqual(clean);
    expect(await check(exact)).toEqual(clean);
    // The fixture's authored endpoint, snapshots, lock and artifacts agree.
    // Only a fixed scope can distinguish this valid alternate baseline.
    for (const [label, selection] of [
      [
        "pilot",
        {
          id: "widgets.read",
          resourceId: "widgets",
          source: { method: "GET", path: "/widgets/{id}" },
        },
      ],
      ["endpoint id", { ...exact, id: `${resource}.other` }],
      ["resource", { ...exact, resourceId: "other" }],
      ["method", { ...exact, source: { ...exact.source, method: "POST" } }],
      ["path", { ...exact, source: { ...exact.source, path: "/other" } }],
    ]) {
      expect(await check(selection), label).toEqual({
        ok: false,
        reason: "invalid-baseline",
      });
    }
    expect(await snapshot(root)).toEqual(before);
  });
});
