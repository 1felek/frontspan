import { Buffer } from "node:buffer";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";
import { loadConfig, loadEffectiveConfig } from "@frontspan/core/config";
import { inspectRevision } from "@frontspan/core/config-writer";
import { afterEach, expect, it, vi } from "vitest";
import { renderValidatedServiceGeneration } from "../../src/schemas/generate.js";
import { renderServiceGeneration } from "../../src/services/generate.js";
import { prepareFirstGeneration } from "../../src/sync/first-generation.js";
import { verifySnapshot } from "../../src/sync/snapshot.js";
import { offlineReplayPins } from "../../src/sync/workflow.js";
import { replayRuntimeBaseline } from "../../src/sync/runtime-replay.js";
import { create, snapshot } from "./ownership-fixture.mjs";
import { bytes, canonical, digest, pass } from "./snapshot-fixture.mjs";

vi.mock(import("../../src/schemas/generate.js"), { spy: true });
vi.mock(import("../../src/services/generate.js"), { spy: true });
afterEach(() => {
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
async function fixture(run, { mutate = () => {}, editLock = () => {} } = {}) {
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

it("refuses even Core-valid changes with independently refreshed candidate pins", () =>
  fixture(async ({ root, resource, endpoint, staged, after, replay }) => {
    for (const [path, original, change] of [
      [rootPath, root, (r) => (r.project.name = "another")],
      [rootPath, root, (r) => (r.modules.validation = false)],
      [rootPath, root, (r) => (r.modules.query = true)],
      [
        resourcePath,
        resource,
        (r) => (r.upstream.auth = { kind: "forward", adapterId: "session" }),
      ],
      [
        resourcePath,
        resource,
        (r) => (r.direct.publicBaseUrl.value = "http://widgets.test"),
      ],
      [
        resourcePath,
        resource,
        (r) => (r.upstream.baseUrl.value = "https://backend.test:8443"),
      ],
      [resourcePath, resource, (r) => (r.defaults = { timeoutMs: 15000 })],
      [endpointPath, endpoint, (e) => (e.policies.validation = "warn")],
      [endpointPath, endpoint, (e) => (e.policies.retries = 1)],
      [endpointPath, endpoint, (e) => (e.name = "otherName")],
      [endpointPath, endpoint, (e) => (e.source.path = "/changed/{id}")],
      [endpointPath, endpoint, (e) => (e.response.mapping = { data: "/id" })],
    ]) {
      const copy = JSON.parse(JSON.stringify(original));
      change(copy);
      const file = join(staged, path);
      await writeFile(file, bytes(copy));
      Object.assign(after, await settings(staged), {
        revision: (await inspectRevision(staged, options)).revision,
      });
      expect(await replay(), canonical(copy)).toBeUndefined();
      await writeFile(file, bytes(original));
    }
  }));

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

it("rejects raw, snapshot, lock and generated before-image drift on either checkout", () =>
  fixture(async ({ original, staged, replay, snapshotPath }) => {
    for (const dir of [original, staged]) {
      for (const path of [
        rawPath,
        snapshotPath,
        lockPath,
        "src/generated/index.ts",
        "src/generated/widgets/types.ts",
        "src/generated/widgets/index.ts",
      ]) {
        const file = join(dir, path);
        const saved = await readFile(file);
        await writeFile(file, Buffer.concat([saved, Buffer.from(" ")]));
        expect(await replay()).toBeUndefined();
        await writeFile(file, saved);
      }
    }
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
