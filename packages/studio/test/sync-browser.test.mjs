import assert from "node:assert/strict";
import test from "node:test";
import { createProjectClient } from "../src/browser/project-client.ts";
import {
  createProjectStub,
  demoCode,
  demoPreview,
} from "../src/browser/project-stub.ts";

const envelope = (result, status) =>
  globalThis.Response.json({ schemaVersion: 1, result }, { status });
const success = (data) => ({ ok: true, data });
const refusal = (reason, code) => ({
  ok: false,
  reason,
  diagnostics: [{ code, severity: "error" }],
});

async function pairedClient(fetch) {
  const client = createProjectClient(fetch);
  assert.deepEqual(await client.pair(demoCode), { paired: true });
  return client;
}

test("Check sends only an empty JSON object and never invokes the preview fixture", async () => {
  let baselineReads = 0;
  let previewReads = 0;
  const stub = createProjectStub(undefined, {
    check: () => {
      baselineReads++;
      return success({ status: "clean" });
    },
    preview: () => {
      previewReads++;
      return success(demoPreview);
    },
  });
  const calls = [];
  const client = await pairedClient((path, init) => {
    calls.push({ path, init });
    return stub(path, init);
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(await client.check(), success({ status: "clean" }));
  assert.equal(baselineReads, 1);
  assert.equal(previewReads, 0);
  assert.deepEqual(await client.preview(), success(demoPreview));
  assert.equal(baselineReads, 1);
  assert.equal(previewReads, 1);
  assert.deepEqual(
    calls.map(({ path }) => path),
    ["/api/v1/pair", "/api/v1/check", "/api/v1/sync/preview"],
  );
  for (const { init } of calls.slice(1)) {
    assert.equal(init.method, "POST");
    assert.equal(init.body, "{}");
    assert.deepEqual(init.headers, {
      "X-Frontspan-RPC": "1",
      Authorization: `Bearer ${"f".repeat(64)}`,
      "Content-Type": "application/json",
    });
    assert.equal(init.mode, "same-origin");
    assert.equal(init.credentials, "omit");
    assert.equal(init.cache, "no-store");
  }
});

test("keeps missing, invalid, clean, stale, and conflicting baseline checks distinct", async () => {
  for (const expected of [
    refusal("evidence-unavailable", "EVIDENCE_UNAVAILABLE"),
    refusal("invalid-baseline", "BASELINE_INVALID"),
    success({ status: "clean" }),
    refusal("stale", "STALE"),
    refusal("ownership-conflict", "OWNERSHIP_CONFLICT"),
  ]) {
    const client = await pairedClient(
      createProjectStub(undefined, { check: () => expected }),
    );
    assert.deepEqual(await client.check(), expected);
  }
});

test("preserves the exact preview digest, impact order and counts; failed previews carry no digest", async () => {
  const client = await pairedClient(createProjectStub());
  assert.deepEqual(
    await client.preview(),
    success({
      classification: "review-required",
      planDigest:
        "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      impact: {
        endpointIds: ["shipping.quote", "inventory.list"],
        artifactCount: 3,
      },
      changes: {
        "metadata-only": 0,
        compatible: 1,
        "review-required": 2,
        breaking: 0,
      },
    }),
  );
  for (const expected of [
    refusal("evidence-unavailable", "EVIDENCE_UNAVAILABLE"),
    refusal("invalid-transition", "TRANSITION_INVALID"),
    refusal("result-too-large", "RESULT_TOO_LARGE"),
  ]) {
    const refused = await pairedClient(
      createProjectStub(undefined, { preview: () => expected }),
    );
    assert.deepEqual(await refused.preview(), expected);
  }
});

test("rejects malformed Sync wire results without returning partial preview data", async () => {
  const cases = [
    ["check", success({ status: "stale" }), 200],
    ["check", refusal("invalid-transition", "TRANSITION_INVALID"), 422],
    ["check", refusal("stale", "STALE"), 422],
    [
      "preview",
      success({
        ...demoPreview,
        planDigest: demoPreview.planDigest.toUpperCase(),
      }),
      200,
    ],
    [
      "preview",
      success({ ...demoPreview, planDigest: `${demoPreview.planDigest}\n` }),
      200,
    ],
    ["preview", success({ ...demoPreview, classification: "unknown" }), 200],
    [
      "preview",
      success({
        ...demoPreview,
        impact: { endpointIds: ["not-qualified"], artifactCount: 3 },
      }),
      200,
    ],
    [
      "preview",
      success({
        ...demoPreview,
        impact: { ...demoPreview.impact, artifactCount: -1 },
      }),
      200,
    ],
    [
      "preview",
      success({
        ...demoPreview,
        changes: { ...demoPreview.changes, breaking: 0.5 },
      }),
      200,
    ],
    ["preview", success({ ...demoPreview, changes: { compatible: 1 } }), 200],
    [
      "preview",
      {
        ...refusal("invalid-transition", "TRANSITION_INVALID"),
        planDigest: demoPreview.planDigest,
      },
      422,
    ],
  ];
  for (const [operation, result, status] of cases) {
    const stub = createProjectStub();
    const client = await pairedClient((path, init) =>
      path === "/api/v1/pair" ? stub(path, init) : envelope(result, status),
    );
    assert.deepEqual(await client[operation](), { error: "unavailable" });
  }
});

test("cancels an in-flight stub read without a retry or fixture completion", async () => {
  let reads = 0;
  const stub = createProjectStub(undefined, {
    delayMs: 60_000,
    preview: () => {
      reads++;
      return success(demoPreview);
    },
  });
  const controller = new globalThis.AbortController();
  let requests = 0;
  const client = await pairedClient((path, init) => {
    if (path === "/api/v1/sync/preview") {
      requests++;
      assert.equal(init.signal, controller.signal);
    }
    return stub(path, init);
  });
  const pending = client.preview(controller.signal);
  controller.abort();
  assert.deepEqual(await pending, { error: "cancelled" });
  assert.deepEqual(await client.preview(controller.signal), {
    error: "cancelled",
  });
  assert.equal(requests, 1);
  assert.equal(reads, 0);
});

test("a late preview is discarded even if the pending body ignores the abort signal", async () => {
  const stub = createProjectStub();
  let release;
  let notify;
  const decoding = new Promise((resolve) => {
    notify = resolve;
  });
  const client = await pairedClient(async (path, init) => {
    if (path !== "/api/v1/sync/preview") return stub(path, init);
    return {
      status: 200,
      json: () =>
        new Promise((resolve) => {
          release = resolve;
          notify();
        }),
    };
  });
  const controller = new globalThis.AbortController();
  const pending = client.preview(controller.signal);
  await decoding;
  controller.abort();
  assert.deepEqual(await client.check(), success({ status: "clean" }));
  release({ schemaVersion: 1, result: success(demoPreview) });
  assert.deepEqual(await pending, { error: "cancelled" });
});

test("a fresh client has no persisted Sync session or result", async () => {
  const client = await pairedClient(createProjectStub());
  assert.deepEqual(await client.preview(), success(demoPreview));
  let reads = 0;
  const fresh = createProjectClient(async () => {
    reads++;
    return envelope(success(demoPreview), 200);
  });
  assert.deepEqual(await fresh.check(), { error: "unauthorized" });
  assert.deepEqual(await fresh.preview(), { error: "unauthorized" });
  assert.equal(reads, 0);
});
