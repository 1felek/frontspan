import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import process from "node:process";
import { Buffer } from "node:buffer";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { loadConfig, loadEffectiveConfig } from "@frontspan/core/config";
import { inspectRevision } from "@frontspan/core/config-writer";
import { afterEach, expect, it, vi } from "vitest";
import * as planner from "../../src/plan/index.js";
import * as operations from "../../src/services/admission.js";
import {
  renderSchemaGeneration,
  renderValidatedServiceGeneration,
} from "../../src/schemas/generate.js";
import { renderServiceGeneration } from "../../src/services/generate.js";
import { prepareFirstGeneration } from "../../src/sync/first-generation.js";
import { verifySnapshot } from "../../src/sync/snapshot.js";
import { offlineReplayPins } from "../../src/sync/workflow.js";
import {
  calculateRuntimePins,
  verifyRuntimePins,
} from "../../preflight/runtime-pins.js";
import { verifyRuntimeCandidate } from "../../preflight/runtime-snapshot.js";
import { replayRuntimeBaseline } from "../../preflight/runtime-replay.js";
import { create, snapshot } from "./ownership-fixture.mjs";
import { bytes, canonical, digest, pass } from "./snapshot-fixture.mjs";

vi.mock(import("../../src/schemas/generate.js"), { spy: true });
vi.mock(import("../../src/services/generate.js"), { spy: true });
afterEach(() => {
  expect(renderSchemaGeneration).not.toHaveBeenCalled();
  expect(renderValidatedServiceGeneration).not.toHaveBeenCalled();
  expect(renderServiceGeneration).not.toHaveBeenCalled();
});
const rootPath = "frontspan.config.json";
const endpointPath = "frontspan/endpoints/widgets/read.json";
const resourcePath = "frontspan/resources/widgets.json";
const rawPath = "frontspan/contracts/widgets.swagger.json";
const lockPath = "frontspan/frontspan.lock.json";
const toolchain = {
  frontspan: "0.0.0",
  parser: "1.5.0",
  formatter: "0.0.0",
  emitter: "0.0.0",
};
const options = { evidence: [] };
const operationId = JSON.stringify(["widgets", "GET", "/widgets/{id}"]);
const widget = JSON.stringify(["widgets", "root", "/definitions/Widget"]);

// Independent synthetic projection of the checked-in #107 document, including
// its unselected operation. The adoption guide supplies both known answers.
function projection(documentDigest) {
  const schemas = {};
  const origin = (pointer) => ({
    pointer,
    documentId: "root",
    resourceId: "widgets",
    sourceVersion: "2.0",
  });
  function node(pointer, shape) {
    const id = JSON.stringify(["widgets", "root", pointer]);
    schemas[id] = { id, origin: origin(pointer), ...shape };
    return id;
  }
  node("/definitions/Widget", {
    types: ["object"],
    additionalProperties: false,
    required: ["id"],
    properties: {
      id: node("/definitions/Widget/properties/id", { types: ["string"] }),
    },
  });
  const operations = {};
  for (const path of ["/unrelated", "/widgets/{id}"]) {
    const id = JSON.stringify(["widgets", "GET", path]);
    const pointer = "/paths/~1" + path.slice(1).replace("/", "~1") + "/get";
    const location = pointer + "/parameters/0";
    const parameters =
      id === operationId
        ? [
            {
              name: "id",
              required: true,
              in: "path",
              style: "simple",
              explode: false,
              allowReserved: false,
              origin: origin(location),
              schema: node(location, { types: ["string"] }),
            },
          ]
        : [];
    const schema = node(
      pointer + "/responses/200/schema",
      id === operationId ? { ref: widget } : { types: ["string"] },
    );
    operations[id] = {
      id,
      path,
      method: "GET",
      tags: [],
      security: [],
      origin: origin(pointer),
      parameters,
      responses: [
        {
          status: "200",
          headers: {},
          media: [{ schema, contentType: "application/json" }],
        },
      ],
    };
  }
  const op = operations[operationId];
  const endpoint = {
    id: "widgets.read",
    domain: "widgets",
    name: "readWidget",
    source: { resourceId: "widgets", operationId },
    execution: { mode: "types-only" },
    parameters: op.parameters,
    success: [...op.responses],
    errors: [],
    responseKind: "data",
    policyRef: "widgets.read",
    query: { kind: "none" },
  };
  return {
    snapshotVersion: 1,
    irVersion: 1,
    basePath: "/",
    blockedOperations: [],
    schemas,
    endpoints: { "widgets.read": endpoint },
    source: {
      id: "widgets",
      resourceId: "widgets",
      kind: "openapi",
      version: "2.0",
      documentDigest,
      operations,
      securitySchemes: {},
    },
  };
}

async function settings(root) {
  const authored = await loadConfig(root);
  const effective = await loadEffectiveConfig(root, options);
  expect(authored.ok && effective.ok).toBe(true);
  return {
    root,
    toolchain,
    ...offlineReplayPins(authored.config, effective.config, options),
  };
}
async function fixture(
  run,
  { mutate = () => {}, editLock = () => {}, raw } = {},
) {
  const sandbox = await mkdtemp(
    join(await realpath(tmpdir()), "runtime-replay-"),
  );
  try {
    const original = join(sandbox, "original");
    const staged = join(sandbox, "staged");
    const input = {};
    for (const path of [rootPath, endpointPath, resourcePath, rawPath]) {
      input[path] = await readFile(
        new URL(
          "../../../../scripts/first-generation-local/fixture/" + path,
          import.meta.url,
        ),
      );
      if (path === rawPath && raw) input[path] = Buffer.from(raw);
      await create(original, path, input[path]);
    }
    const rawDigest = digest(input[rawPath]);
    const document = projection(rawDigest);
    mutate(document);
    const snapshotBytes = bytes(document);
    const snapshotDigest = digest(snapshotBytes);
    const snapshotPath =
      "frontspan/contracts/.snapshots/widgets/" +
      snapshotDigest.slice(7) +
      ".json";
    const { snapshot: verified, selectedIR } = pass(
      verifySnapshot("widgets", snapshotBytes),
    );
    const before = await settings(original);
    const generated = pass(
      prepareFirstGeneration({
        resourceId: "widgets",
        contractPath: rawPath,
        rawDigest,
        snapshotDigest,
        snapshotBytes,
        endpoint: JSON.parse(input[endpointPath]),
        basePath: verified.basePath,
        catalog: {
          sources: { widgets: verified.source },
          schemas: verified.schemas,
        },
        selectedIR,
        operationFindings: [],
        settings: {
          ...before,
          generatedRoot: "src/generated",
          profile: { mode: "types" },
        },
      }),
    );
    const lock = JSON.parse(generated.lockText);
    const outputs = Object.fromEntries(
      generated.artifacts.map((a) => [a.path, Buffer.from(a.content)]),
    );
    editLock(lock, outputs);
    const owned = {
      ...outputs,
      [lockPath]: bytes(lock),
      [snapshotPath]: snapshotBytes,
    };
    for (const [path, data] of Object.entries(owned))
      await create(original, path, data);
    const root = JSON.parse(input[rootPath]);
    const endpoint = JSON.parse(input[endpointPath]);
    const resource = JSON.parse(input[resourcePath]);
    root.modules.validation = true;
    endpoint.execution.mode = "direct";
    endpoint.policies = { validation: "strict", retries: 0 };
    resource.upstream = {
      baseUrl: { kind: "literal", value: "https://backend.test" },
      auth: { kind: "none" },
    };
    resource.direct = {
      allowed: true,
      publicBaseUrl: { kind: "literal", value: "https://widgets.test" },
    };
    for (const [path, data] of Object.entries({
      ...owned,
      [rawPath]: input[rawPath],
      [rootPath]: bytes(root),
      [resourcePath]: bytes(resource),
      [endpointPath]: bytes(endpoint),
    }))
      await create(staged, path, data);
    before.revision = (await inspectRevision(original, options)).revision;
    const after = {
      ...(await settings(staged)),
      revision: (await inspectRevision(staged, options)).revision,
    };
    const entries = new Map();
    const files = {};
    for (const [path, data] of Object.entries({ ...input, ...owned })) {
      const hash = digest(data);
      entries.set(hash, data);
      files[path] = { size: data.length, digest: hash };
    }
    const encoded = Buffer.from(
      canonical({ revision: before.revision, files }),
    );
    const scope = {
      mode: "types",
      revision: before.revision,
      captureDigest: digest(encoded),
      rawDigest,
      snapshotDigest,
      lockDigest: digest(owned[lockPath]),
    };
    const accepted = [scope, encoded, [...entries]];
    const replay = () => replayRuntimeBaseline(before, after, accepted);
    await run({
      sandbox,
      staged,
      original,
      root,
      endpoint,
      resource,
      before,
      after,
      scope,
      replay,
      accepted,
      snapshotPath,
    });
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
}

it("replays the exact #107 lock, detaches the handoff and leaves both checkouts untouched", () =>
  fixture(async ({ sandbox, scope, replay, before, after, accepted }) => {
    expect(scope.snapshotDigest).toBe(
      "sha256:2ae468de0203da76966f441185c76ed3b0466e06780847b0cc7ccac77e1209ef",
    );
    expect(scope.lockDigest).toBe(
      "sha256:7b58cf4ca925c6dc8349386462fdea482503f78e7dfef5eeff194251249b157d",
    );
    const tree = await snapshot(sandbox);
    const pending = replay();
    accepted[1].fill(0);
    accepted[2].forEach(([, data]) => data.fill(0));
    const result = await pending;
    expect(result).toBeDefined();
    expect(result.baseline.typePlanInputDigest).toBe(
      result.baseline.finalPlanInputDigest,
    );
    expect(result.baseline.configDigest).toBe(before.configDigest);
    expect(result.candidate.policyDigest).toBe(after.policyDigest);
    expect(result.candidate.policyDigest).not.toBe(before.policyDigest);
    expect(Object.isFrozen(result.candidate.endpoint.execution)).toBe(true);
    result.readRaw().fill(0);
    expect(digest(result.readRaw())).toBe(scope.rawDigest);
    expect(await snapshot(sandbox)).toEqual(tree);
  }));

it("rejects stale or cross-role evidence and carrier drift", () =>
  fixture(async ({ before, after, accepted, replay }) => {
    for (const side of [before, after]) {
      for (const key of ["revision", "configDigest", "policyDigest"]) {
        const saved = side[key];
        side[key] = (side === before ? after : before)[key];
        expect(await replay()).toBeUndefined();
        side[key] = saved;
      }
      for (const key of Object.keys(toolchain)) {
        side.toolchain = { ...toolchain, [key]: "0.0.1" };
        expect(await replay()).toBeUndefined();
        side.toolchain = toolchain;
      }
    }
    accepted[2].pop();
    expect(await replay()).toBeUndefined();
  }));

// Each mutation starts from the same clean pair, never another case's pins.
it.each([
  ["project name", rootPath, "root", (r) => (r.project.name = "another")],
  ["validation", rootPath, "root", (r) => (r.modules.validation = false)],
  ["query", rootPath, "root", (r) => (r.modules.query = true)],
  [
    "auth",
    resourcePath,
    "resource",
    (r) => (r.upstream.auth = { kind: "forward", adapterId: "session" }),
  ],
  [
    "public URL",
    resourcePath,
    "resource",
    (r) => (r.direct.publicBaseUrl.value = "http://widgets.test"),
  ],
  [
    "upstream port",
    resourcePath,
    "resource",
    (r) => (r.upstream.baseUrl.value = "https://backend.test:8443"),
  ],
  [
    "timeout",
    resourcePath,
    "resource",
    (r) => (r.defaults = { timeoutMs: 15000 }),
  ],
  [
    "validation policy",
    endpointPath,
    "endpoint",
    (e) => (e.policies.validation = "warn"),
  ],
  ["retries", endpointPath, "endpoint", (e) => (e.policies.retries = 1)],
  ["endpoint name", endpointPath, "endpoint", (e) => (e.name = "otherName")],
  [
    "source path",
    endpointPath,
    "endpoint",
    (e) => (e.source.path = "/changed/{id}"),
  ],
  [
    "response mapping",
    endpointPath,
    "endpoint",
    (e) => (e.response.mapping = { data: "/id" }),
  ],
])(
  "refuses Core-valid %s change with independently refreshed candidate pins",
  (_, path, key, change) =>
    fixture(async (pair) => {
      const { staged, after, replay } = pair;
      const original = pair[key];
      const copy = JSON.parse(JSON.stringify(original));
      change(copy);
      const file = join(staged, path);
      await writeFile(file, bytes(copy));
      const refreshed = await settings(staged);
      const { revision } = await inspectRevision(staged, options);
      expect(revision).toBeTypeOf("string");
      expect(revision).not.toBe(after.revision);
      Object.assign(after, refreshed, { revision });
      expect(await replay(), canonical(copy)).toBeUndefined();
      await writeFile(file, bytes(original));
    }),
);

it("binds both destination references even when the policy digest is unchanged", () =>
  fixture(async ({ resource, staged, after, replay }) => {
    for (const ref of [
      resource.upstream.baseUrl,
      resource.direct.publicBaseUrl,
    ]) {
      const original = ref.value;
      for (const replacement of [
        "https://substituted.test",
        original + "/other",
      ]) {
        ref.value = replacement;
        await writeFile(join(staged, resourcePath), bytes(resource));
        const changed = await settings(staged);
        expect(changed.policyDigest).toBe(after.policyDigest);
        expect(changed.configDigest).not.toBe(after.configDigest);
        after.revision = (await inspectRevision(staged, options)).revision;
        expect(await replay()).toBeUndefined();
      }
      ref.value = original;
    }
  }));

it("rejects ambiguous or missing direct eligibility before replay", () =>
  fixture(async ({ resource, staged, replay }) => {
    for (const direct of [
      undefined,
      { ...resource.direct, allowed: false },
      { allowed: true, publicBaseUrl: resource.upstream.baseUrl },
    ]) {
      await writeFile(
        join(staged, resourcePath),
        bytes({ ...resource, direct }),
      );
      expect(await replay()).toBeUndefined();
    }
  }));

for (const role of ["original", "staged"]) {
  it.each([
    rawPath,
    "snapshot",
    lockPath,
    "src/generated/index.ts",
    "src/generated/widgets/types.ts",
    "src/generated/widgets/index.ts",
  ])("rejects " + role + " before-image drift: %s", (path) =>
    fixture(async (pair) => {
      const file = join(
        pair[role],
        path === "snapshot" ? pair.snapshotPath : path,
      );
      const saved = await readFile(file);
      await writeFile(file, Buffer.concat([saved, Buffer.from(" ")]));
      expect(await pair.replay()).toBeUndefined();
      await writeFile(file, saved);
    }),
  );
}

it("rejects an occupied staged service file", () =>
  fixture(async ({ staged, replay }) => {
    await create(staged, "src/generated/widgets/service.ts", "occupied");
    expect(await replay()).toBeUndefined();
  }));

it.each([
  ["base path", (s) => (s.basePath = "/v2")],
  [
    "security requirement",
    (s) => {
      s.source.securitySchemes.token = {
        kind: "apiKey",
        in: "header",
        name: "X-Token",
      };
      s.source.operations[operationId].security = [{ token: [] }];
    },
  ],
  [
    "second response",
    (s) => {
      const response = { status: "404", headers: {}, media: [] };
      s.source.operations[operationId].responses.push(response);
      s.endpoints["widgets.read"].errors.push(response);
    },
  ],
  ["open widget", (s) => (s.schemas[widget].additionalProperties = true)],
  ["optional id", (s) => delete s.schemas[widget].required],
  [
    "constrained input",
    (s) =>
      (s.schemas[
        s.source.operations[operationId].parameters[0].schema
      ].constraints = { minLength: 2 }),
  ],
  [
    "wrong media",
    (s) =>
      (s.source.operations[operationId].responses[0].media[0].contentType =
        "application/problem+json"),
  ],
])("refuses replayable but ineligible %s", (_, mutate) =>
  fixture(async ({ replay }) => expect(await replay()).toBeUndefined(), {
    mutate,
  }),
);

it.each([
  ["generation", (l) => (l.generationInputDigest = digest("other"))],
  ["policy", (l) => (l.policyDigest = digest("other"))],
  ["source", (l) => (l.resources.widgets.sourceDigest = digest("other"))],
  ["parser", (l) => (l.toolchain.parser = "1.18.1")],
  [
    "substituted output",
    (lock, outputs) => {
      const path = "src/generated/widgets/types.ts";
      outputs[path] = Buffer.from("other");
      lock.artifacts[path].digest = digest(outputs[path]);
    },
  ],
])("rejects internally rehashed %s", (_, editLock) =>
  fixture(async ({ replay }) => expect(await replay()).toBeUndefined(), {
    editLock,
  }),
);

async function stageCandidate(
  { staged, scope, before, after, accepted },
  change = () => {},
) {
  const document = projection(scope.rawDigest);
  document.endpoints["widgets.read"].execution.mode = "direct";
  change(document);
  const data = bytes(document);
  const pin = digest(data);
  const path =
    "frontspan/contracts/.snapshots/widgets/" + pin.slice(7) + ".json";
  await create(staged, path, data);
  const verified = pass(verifySnapshot("widgets", data));
  const selection = {
    resourceId: "widgets",
    originalBasePath: "/",
    rawDigest: scope.rawDigest,
    catalog: {
      sources: { widgets: document.source },
      schemas: document.schemas,
    },
    operationFindings: [],
    selectedIR: verified.selectedIR,
  };
  return {
    selection,
    path,
    pin,
    inputs: [before, after, accepted, pin, () => selection],
    expected: {
      baselineCaptureDigest: scope.captureDigest,
      stagedRevision: after.revision,
      configDigest: after.configDigest,
      policyDigest: after.policyDigest,
      rawDigest: scope.rawDigest,
      sourceDigest: verified.resourcePin.sourceDigest,
      snapshotDigest: pin,
      exposedDigest: verified.endpointPins["widgets.read"].exposedDigest,
      // Known answers from a separate #107 pinned import and direct type plan.
      typePlanInputDigest:
        "sha256:5dfeec978b3840960936fc9f54ea80755318c850b11878214ac6fa346ec81d88",
      operationDigest:
        "sha256:8ff955bec7823bdbbdf5fdb53f47ce7b5e9fd9917b16ec51498f4bdbd0b7d296",
    },
    verify: (select = () => selection, expected = pin) =>
      verifyRuntimeCandidate(before, after, accepted, expected, select),
  };
}

// As in the #86 bridge, execute OpenAPI's own private adapter in its package.
// Only the fixed synthetic widget result travels back, not an importer export.
function realSelection(file) {
  const require = createRequire(import.meta.url);
  const manifest = require.resolve("vitest/package.json");
  const bin = join(dirname(manifest), require(manifest).bin.vitest);
  const child = spawnSync(
    process.execPath,
    [
      bin,
      "run",
      "--no-cache",
      "test/integration/offline.test.mjs",
      "-t",
      "selects the explicit runtime root",
    ],
    {
      cwd: fileURLToPath(new URL("../../../openapi/", import.meta.url)),
      env: {
        CI: "true",
        NO_COLOR: "1",
        NODE_DISABLE_COMPILE_CACHE: "1",
        FRONTSPAN_A3_WIDGET_FILE: file,
        TMPDIR: tmpdir(),
      },
      timeout: 25000,
      killSignal: "SIGKILL",
      encoding: "utf8",
      maxBuffer: 1024 ** 2,
    },
  );
  expect(child.status, child.stderr || child.stdout).toBe(0);
  const matches = [...child.stdout.matchAll(/^A3_WIDGET (.+)$/gmu)];
  expect(matches).toHaveLength(1);
  return JSON.parse(matches[0][1]);
}

it(
  "compares the real pinned sandbox selection with the exact staged snapshot or fails closed on unavailable hosts",
  { timeout: 30000 },
  () =>
    fixture(async (f) => {
      const { pin, expected, selection } = await stageCandidate(f);
      const original = await snapshot(f.sandbox);
      let imported;
      const select = vi.fn((file) => {
        imported = realSelection(file);
        return imported;
      });
      const result = await verifyRuntimePins(
        expected,
        f.before,
        f.after,
        f.accepted,
        pin,
        select,
      );
      expect(select).toHaveBeenCalledExactlyOnceWith(
        join(f.staged, rawPath),
        f.scope.rawDigest,
        f.endpoint,
      );
      if (imported === null) expect(result).toBeUndefined();
      else {
        expect(imported).toEqual(selection);
        expect(result.candidate.typePlanInputDigest).toBe(
          expected.typePlanInputDigest,
        );
        expect(result.candidate.operationDigest).toBe(expected.operationDigest);
        expect(result.candidate.snapshotDigest).toBe(pin);
        expect(result.candidate.selectedIR).toEqual(imported.selectedIR);
        expect(Object.isFrozen(result.candidate.selectedIR.endpoints)).toBe(
          true,
        );
        expect(result.candidate.exposedDigest).not.toBe(
          result.baseline.exposedDigest,
        );
        expect(result.rawDigest).toBe(f.scope.rawDigest);
      }
      expect(await snapshot(f.sandbox)).toEqual(original);
    }),
);

it("rejects defaulted evidence, changed IR, catalog, staged bytes and raw drift", () =>
  fixture(async (f) => {
    const { selection, path, verify } = await stageCandidate(f);
    expect(await verify()).toBeDefined();
    for (const change of [
      (s) => delete s.originalBasePath,
      (s) => (s.originalBasePath = "/v2"),
      (s) => (s.rawDigest = digest("other")),
      (s) => (s.selectedIR.endpoints["widgets.read"].name = "other"),
      (s) => delete s.selectedIR.schemas[widget],
      (s) =>
        delete s.catalog.sources.widgets.operations[
          JSON.stringify(["widgets", "GET", "/unrelated"])
        ],
      (s) => s.operationFindings.push({ operationId: operationId }),
    ]) {
      const altered = JSON.parse(JSON.stringify(selection));
      change(altered);
      expect(await verify(() => altered)).toBeUndefined();
    }
    expect(await verify(() => undefined)).toBeUndefined();
    expect(
      await verify(() => selection, f.scope.snapshotDigest),
    ).toBeUndefined();
    expect(await verify(() => selection, digest("absent"))).toBeUndefined();
    const stagedFile = join(f.staged, path);
    const saved = await readFile(stagedFile);
    await writeFile(stagedFile, Buffer.concat([saved, Buffer.from(" ")]));
    expect(await verify()).toBeUndefined();
    await writeFile(stagedFile, saved);
    await writeFile(join(f.staged, rawPath), "changed");
    const select = vi.fn(() => selection);
    expect(await verify(select)).toBeUndefined();
    expect(select).not.toHaveBeenCalled();
  }));

it.each([
  '{"swagger":"2.0"}',
  '{"swagger":"2.0","basePath":null}',
  '{"swagger":"2.0","basePath":"/v2"}',
  '{"swagger":"2.0","basePath":"/","basePath":"/"}',
])("refuses a defaulted projection over a re-pinned original %s", (raw) =>
  fixture(
    async (f) => {
      const { verify } = await stageCandidate(f);
      expect(await f.replay()).toBeDefined();
      expect(await verify()).toBeUndefined();
    },
    { raw },
  ),
);

it("refuses matching imported and staged substitutions against the original source and authored endpoint", () =>
  fixture(async (f) => {
    for (const change of [
      (s) => (s.endpoints["widgets.read"].name = "substitution"),
      (s) => (s.endpoints["widgets.read"].responseMapping = {}),
      (s) =>
        delete s.source.operations[
          JSON.stringify(["widgets", "GET", "/unrelated"])
        ],
    ]) {
      const { verify } = await stageCandidate(f, change);
      expect(await verify()).toBeUndefined();
    }
  }));

it("measures only the candidate type plan and direct operation, rechecking A3 on every use", () =>
  fixture(async (f) => {
    const { inputs, expected, selection } = await stageCandidate(f);
    const select = vi.fn(() => selection);
    inputs[4] = select;
    const tree = await snapshot(f.sandbox);
    const pins = await calculateRuntimePins(...inputs);
    expect(pins).toEqual(expected);
    expect(Object.isFrozen(pins)).toBe(true);
    const pending = verifyRuntimePins(expected, ...inputs);
    expected.operationDigest = digest("changed after call");
    const result = await pending;
    expect(result.candidate.operationDigest).toBe(pins.operationDigest);
    expect(result.candidate.typePlanInputDigest).toBe(
      result.baseline.typePlanInputDigest,
    );
    expect(Object.isFrozen(result.candidate)).toBe(true);
    expect(result.candidate).not.toHaveProperty("finalPlanInputDigest");
    expect(result.candidate).not.toHaveProperty("authority");
    expect(select).toHaveBeenCalledTimes(2);
    expect(await snapshot(f.sandbox)).toEqual(tree);
  }));

it("refuses incomplete, noncanonical or ambiguous expected pins before selection", () =>
  fixture(async (f) => {
    const { inputs, expected } = await stageCandidate(f);
    const select = vi.fn(inputs[4]);
    inputs[4] = select;
    const getter = vi.fn(() => expected.operationDigest);
    for (const bad of [
      undefined,
      null,
      {},
      Object.create(expected),
      new Proxy(expected, {}),
      { ...expected, finalPlanInputDigest: expected.typePlanInputDigest },
      { ...expected, operationDigest: expected.operationDigest.toUpperCase() },
      { ...expected, typePlanInputDigest: expected.typePlanInputDigest + "\n" },
      { ...expected, operationDigest: [expected.operationDigest] },
      Object.defineProperty({ ...expected }, "operationDigest", {
        get: getter,
      }),
      Object.defineProperty({ ...expected }, "hidden", { value: true }),
    ]) {
      expect(await verifyRuntimePins(bad, ...inputs)).toBeUndefined();
    }
    expect(getter).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
  }));

it("rejects pin substitutions including baseline operation, generation and swapped semantic hashes", () =>
  fixture(async (f) => {
    const { inputs, expected } = await stageCandidate(f);
    const { baseline } = await f.replay();
    for (const field of Object.keys(expected)) {
      const replacement =
        field === "operationDigest"
          ? "sha256:332bafa5ec0ba48a7ad465e33ffdd986a04dc4c60b1d122579ebecec9c342f30"
          : baseline.generationInputDigest;
      expect(
        await verifyRuntimePins(
          { ...expected, [field]: replacement },
          ...inputs,
        ),
        field,
      ).toBeUndefined();
    }
    expect(
      await verifyRuntimePins(
        {
          ...expected,
          typePlanInputDigest: expected.operationDigest,
          operationDigest: expected.typePlanInputDigest,
        },
        ...inputs,
      ),
    ).toBeUndefined();
  }));

it("rejects replay across a destination change even when both semantic digests are unchanged", () =>
  fixture(async (f) => {
    const { inputs, expected } = await stageCandidate(f);
    f.resource.direct.publicBaseUrl.value = "https://other.test";
    await writeFile(join(f.staged, resourcePath), bytes(f.resource));
    Object.assign(f.after, await settings(f.staged), {
      revision: (await inspectRevision(f.staged, options)).revision,
    });
    const changed = await calculateRuntimePins(...inputs);
    expect(changed.typePlanInputDigest).toBe(expected.typePlanInputDigest);
    expect(changed.operationDigest).toBe(expected.operationDigest);
    expect(changed.policyDigest).toBe(expected.policyDigest);
    expect(changed.configDigest).not.toBe(expected.configDigest);
    expect(await verifyRuntimePins(expected, ...inputs)).toBeUndefined();
  }));

it("returns no partial pins on import substitution or staged snapshot drift", () =>
  fixture(async (f) => {
    const { inputs, expected, path, selection } = await stageCandidate(f);
    expect(await calculateRuntimePins(...inputs)).toEqual(expected);
    inputs[4] = () => ({
      ...selection,
      selectedIR: { ...selection.selectedIR, schemas: {} },
    });
    expect(await calculateRuntimePins(...inputs)).toBeUndefined();
    expect(await verifyRuntimePins(expected, ...inputs)).toBeUndefined();
    inputs[4] = () => selection;
    await writeFile(join(f.staged, path), "{}");
    expect(await calculateRuntimePins(...inputs)).toBeUndefined();
    expect(await verifyRuntimePins(expected, ...inputs)).toBeUndefined();
  }));

it("plans the verified direct IR and refuses planner drift or missing operation evidence", () =>
  fixture(async (f) => {
    const { inputs, expected, selection } = await stageCandidate(f);
    const plan = vi.spyOn(planner, "planGeneration");
    const operation = vi.spyOn(operations, "directOperationDigest");
    try {
      const result = await verifyRuntimePins(expected, ...inputs);
      const ir = result.candidate.selectedIR;
      expect(plan.mock.calls.at(-1)[0].ir).toBe(ir);
      expect(operation.mock.calls.at(-1)[0]).toBe(ir);
      expect(operation.mock.calls.at(-1)[1]).toBe(ir.endpoints["widgets.read"]);
      // Install each failure only after the original types-only replay.
      inputs[4] = () => {
        plan.mockReturnValueOnce({
          ok: true,
          value: { inputDigest: digest("planner drift") },
        });
        return selection;
      };
      expect(await calculateRuntimePins(...inputs)).toBeUndefined();
      expect(operation).toHaveBeenCalledTimes(1);
      inputs[4] = () => selection;
      operation.mockReturnValueOnce(undefined);
      expect(await calculateRuntimePins(...inputs)).toBeUndefined();
    } finally {
      operation.mockRestore();
      plan.mockRestore();
    }
  }));
