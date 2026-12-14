import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { realpath } from "node:fs/promises";
import { Socket } from "node:net";
import { join, sep } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import fixture from "./breaking.json" with { type: "json" };

const [consumer, projectRoot] = process.argv.slice(2);
const installed = join(consumer, "node_modules") + sep;
for (const specifier of [
  "@frontspan/core/config",
  "@frontspan/codegen/sync-read",
  "@frontspan/studio/server",
]) {
  const entry = await realpath(fileURLToPath(import.meta.resolve(specifier)));
  assert(
    entry.startsWith(installed),
    specifier + " resolved outside the installed consumer",
  );
}

// Only the harness's connections to the bound server may use TCP. Count
// rejected attempts too, so a swallowed upstream failure cannot pass.
let port;
let blockedConnections = 0;
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (
    port === undefined ||
    options?.host !== "127.0.0.1" ||
    Number(options.port) !== port ||
    options.path
  ) {
    blockedConnections++;
    throw new Error("Unexpected network connection during packed Sync parity");
  }
  return Reflect.apply(connect, this, args);
};

const { startStudio } = await import("@frontspan/studio/server");
const { createStudioReadService } = await import("./studio-service.mjs");

// Frozen from #86's breaking workflow-fixture. Lock and snapshot strings
// retain their exact bytes. The known digest is from #86's
// previewSyncTransition with inspectRevision on those same authored files.
function capture(side, state) {
  if (state === "missing") return undefined;
  return {
    settings: globalThis.structuredClone(fixture.settings),
    lockBytes: Buffer.from(
      state === "invalid"
        ? "{}\n"
        : (side.lock ?? fixture.files[side.lockPath]),
    ),
    snapshots: new Map([
      [fixture.resourceId, Buffer.from(fixture.files[side.snapshotPath])],
    ]),
  };
}

let baseline;
let candidate;
let calls;
const service = createStudioReadService(
  { projectRoot },
  async () => ({ evidence: [] }),
  {
    baseline: () => {
      calls.baseline++;
      return capture(fixture.baseline, baseline);
    },
    candidate: () => {
      calls.candidate++;
      return capture(fixture.candidate, candidate);
    },
  },
);

let origin;
let code;
let token;
let dispatches = 0;
const controller = new globalThis.AbortController();
const server = await startStudio({
  service: {
    project(context) {
      dispatches++;
      return service.project(context);
    },
    check(context) {
      dispatches++;
      return service.check(context);
    },
    preview(context) {
      dispatches++;
      return service.preview(context);
    },
  },
  signal: controller.signal,
  launch(details) {
    const url = new URL(details.origin);
    assert(
      url.origin === details.origin &&
        url.protocol === "http:" &&
        url.hostname === "127.0.0.1" &&
        url.port,
      "expected a canonical loopback origin",
    );
    origin = url.origin;
    port = Number(url.port);
    code = details.pairingCode;
  },
});

async function rpc(path, status, body) {
  const headers = {
    "X-Frontspan-RPC": "1",
    Origin: origin,
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = "Bearer " + token;
  const response = await globalThis.fetch(origin + "/api/v1/" + path, {
    method: body === undefined ? "GET" : "POST",
    headers,
    body: JSON.stringify(body),
    redirect: "error",
    signal: globalThis.AbortSignal.timeout(8_000),
  });
  assert.equal(response.status, status, "packed Studio RPC " + path);
  return response.json().catch(() => {
    throw new Error("Invalid JSON from packed Studio RPC " + path);
  });
}

async function parity(method, status, expected, expectedCalls) {
  const path = method === "check" ? "check" : "sync/preview";
  const label =
    method + " (baseline=" + baseline + ", candidate=" + candidate + ")";
  calls = { baseline: 0, candidate: 0 };
  const direct = await service[method]({ signal: controller.signal });
  assert.deepEqual(direct, expected, "direct " + label);
  assert.deepEqual(calls, expectedCalls, "direct captures for " + label);

  calls = { baseline: 0, candidate: 0 };
  const wire = await rpc(path, status, {});
  assert.deepEqual(
    wire,
    { schemaVersion: 1, result: direct },
    "packed parity for " + label,
  );
  assert.deepEqual(calls, expectedCalls, "packed captures for " + label);
}

function failure(reason, code) {
  return { ok: false, reason, diagnostics: [{ code, severity: "error" }] };
}

try {
  assert.deepEqual(await rpc("project", 401), {
    schemaVersion: 1,
    result: { error: "unauthorized" },
  });
  assert.equal(
    dispatches,
    0,
    "unauthorized requests must not reach the packed service",
  );
  const pair = await rpc("pair", 200, { code });
  code = undefined;
  assert(
    pair?.schemaVersion === 1 &&
      typeof pair.result?.token === "string" &&
      pair.result.token.length >= 43,
    "packed Studio pairing failed",
  );
  token = pair.result.token;
  assert.deepEqual(await rpc("check", 400, { unexpected: true }), {
    schemaVersion: 1,
    result: { error: "invalid-request" },
  });
  assert.equal(
    dispatches,
    0,
    "malformed requests must not reach the packed service",
  );
  const directProject = await service.project({ signal: controller.signal });
  assert(
    directProject.ok,
    "valid synthetic project should pass direct projection",
  );
  assert.deepEqual(await rpc("project", 200), {
    schemaVersion: 1,
    result: directProject,
  });
  assert.equal(
    dispatches,
    1,
    "exactly the paired project request reached the packed service",
  );

  const clean = { ok: true, data: { status: "clean" } };
  const missing = failure("evidence-unavailable", "EVIDENCE_UNAVAILABLE");
  const invalidBaseline = failure("invalid-baseline", "BASELINE_INVALID");
  const invalidTransition = failure("invalid-transition", "TRANSITION_INVALID");
  const baselineOnly = { baseline: 1, candidate: 0 };
  const both = { baseline: 1, candidate: 1 };

  baseline = "missing";
  candidate = "valid";
  await parity("check", 403, missing, baselineOnly);
  await parity("preview", 403, missing, baselineOnly);

  baseline = "valid";
  candidate = "missing";
  await parity("check", 200, clean, baselineOnly);
  await parity("preview", 403, missing, both);

  candidate = "invalid";
  await parity("check", 200, clean, baselineOnly);
  await parity("preview", 422, invalidTransition, both);

  baseline = "invalid";
  candidate = "valid";
  await parity("check", 422, invalidBaseline, baselineOnly);
  await parity("preview", 422, invalidTransition, both);

  baseline = "valid";
  await parity("check", 200, clean, baselineOnly);
  await parity("preview", 200, { ok: true, data: fixture.expected }, both);
} finally {
  try {
    await server.close();
  } finally {
    Socket.prototype.connect = connect;
    assert.equal(
      blockedConnections,
      0,
      "packed Sync attempted non-harness TCP traffic",
    );
  }
}
