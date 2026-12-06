import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL, URL } from "node:url";
import { Worker } from "node:worker_threads";
import { startHttp } from "../src/http.mjs";
import { loadAssets } from "../src/packaged-assets.mjs";

const success = (data) => ({ ok: true, data });
const project = {
  configVersion: 1,
  profile: null,
  resources: [{ id: "pets" }],
  endpoints: [],
  diagnostics: [],
};
const preview = {
  classification: "compatible",
  planDigest: `sha256:${"f".repeat(64)}`,
  impact: { endpointIds: ["pets.list"], artifactCount: 2 },
  changes: {
    "metadata-only": 0,
    compatible: 1,
    "review-required": 0,
    breaking: 0,
  },
};
const paths = {
  pair: "/api/v1/pair",
  project: "/api/v1/project",
  check: "/api/v1/check",
  preview: "/api/v1/sync/preview",
};

async function fixture(
  t,
  overrides = {},
  assets = new Map(),
  start = startHttp,
) {
  let details;
  const controller = new globalThis.AbortController();
  const calls = [];
  const service = Object.fromEntries(
    Object.entries({
      project: () => success(project),
      check: () => success({ status: "clean" }),
      preview: () => success(preview),
    }).map(([role, fn]) => [
      role,
      async (context) => {
        calls.push(role);
        assert.deepEqual(Object.keys(context), ["signal"]);
        return (overrides[role] ?? fn)(context);
      },
    ]),
  );
  const waitForLaunch = start(
    {
      service,
      signal: controller.signal,
      launch: (value) => {
        details = value;
      },
    },
    assets,
  );
  const handle = await waitForLaunch;
  t.after(() => handle.close());
  const { origin, pairingCode } = details;
  function rpc(role, opts = {}) {
    const method = opts.method ?? (role === "project" ? "GET" : "POST");
    const body =
      opts.body ??
      (role === "pair" ? JSON.stringify({ code: pairingCode }) : "{}");
    const withBody = method === "POST" || opts.body !== undefined;
    return exchange(
      origin,
      opts.path ?? paths[role],
      method,
      {
        "X-Frontspan-RPC": "1",
        ...(method === "POST"
          ? { Origin: origin, "Content-Type": "application/json" }
          : {}),
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
        ...(withBody && !opts.chunked
          ? { "Content-Length": Buffer.byteLength(body) }
          : {}),
        ...opts.headers,
      },
      withBody ? body : undefined,
    );
  }
  return { ...handle, controller, calls, origin, rpc, pairingCode };
}

function exchange(origin, path, method, headers, body) {
  return new Promise((resolve, reject) => {
    const req = request(
      origin,
      { path, method, headers, agent: false },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.once("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString(),
          }),
        );
        res.once("error", reject);
      },
    );
    req.once("error", reject);
    req.setTimeout(22000, () => req.destroy(new Error("test client timeout")));
    req.end(body);
  });
}

function envelope(response, status, result) {
  assert.equal(response.status, status);
  assert.deepEqual(JSON.parse(response.body), { schemaVersion: 1, result });
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["access-control-allow-origin"], undefined);
  assert.equal(response.headers["set-cookie"], undefined);
}

async function pair(f) {
  const response = await f.rpc("pair");
  assert.equal(response.status, 200);
  const { token } = JSON.parse(response.body).result;
  assert.match(token, /^[a-f0-9]{64}$/);
  envelope(response, 200, { token });
  return token;
}

test("strict admission and DTOs on all four approved routes", async (t) => {
  const f = await fixture(t);
  const prePair = await f.rpc("project");
  envelope(prePair, 401, { error: "unauthorized" });
  envelope(await f.rpc("pair", { headers: { Origin: "null" } }), 403, {
    error: "forbidden",
  });
  envelope(
    await f.rpc("pair", {
      body: `{"code":"${f.pairingCode}","code":"${f.pairingCode}"}`,
    }),
    400,
    { error: "invalid-request" },
  );
  const token = await pair(f);
  envelope(await f.rpc("pair"), 401, { error: "unauthorized" });
  const noOrigin = await exchange(
    f.origin,
    paths.check,
    "POST",
    {
      "X-Frontspan-RPC": "1",
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    "{}",
  );
  envelope(noOrigin, 403, { error: "forbidden" });
  for (const [role, options, status, error] of [
    [
      "project",
      {
        headers: {
          Host: "localhost:80",
          "X-Forwarded-Host": new URL(f.origin).host,
        },
      },
      403,
      "forbidden",
    ],
    [
      "project",
      { headers: { Origin: "http://127.0.0.1:1" } },
      403,
      "forbidden",
    ],
    [
      "project",
      { headers: { "Sec-Fetch-Site": "cross-site" } },
      403,
      "forbidden",
    ],
    [
      "project",
      { headers: { "Sec-Fetch-Site": "same-site" } },
      403,
      "forbidden",
    ],
    ["project", { headers: { "X-Frontspan-RPC": "0" } }, 401, "unauthorized"],
    [
      "project",
      { headers: { Authorization: "Bearer wrong" } },
      401,
      "unauthorized",
    ],
    ["project", { body: "{}" }, 400, "invalid-request"],
    [
      "project",
      { path: `${paths.project}?profile=demo` },
      400,
      "invalid-request",
    ],
    [
      "project",
      { method: "OPTIONS", headers: { Origin: "https://example.invalid" } },
      403,
      "forbidden",
    ],
    ["check", { headers: { Authorization: "" } }, 401, "unauthorized"],
    ["check", { method: "GET" }, 405, "method-not-allowed"],
    [
      "check",
      { headers: { "Content-Type": "text/plain" } },
      400,
      "invalid-request",
    ],
    [
      "check",
      { headers: { "Content-Type": "application/json; charset=latin1" } },
      400,
      "invalid-request",
    ],
    [
      "check",
      { headers: { "Content-Encoding": "gzip" } },
      400,
      "invalid-request",
    ],
    ["check", { body: "{invalid" }, 400, "invalid-request"],
    [
      "check",
      { body: Buffer.from([0x7b, 0xff, 0x7d]) },
      400,
      "invalid-request",
    ],
    ["check", { body: " ".repeat(1023) + "{}" }, 413, "too-large"],
    [
      "check",
      { body: " ".repeat(1023) + "{}", chunked: true },
      413,
      "too-large",
    ],
    ["preview", { headers: { Authorization: "" } }, 401, "unauthorized"],
    [
      "preview",
      {
        body: JSON.stringify({
          path: "not-a-source",
          url: "https://example.invalid",
          command: "noop",
          credential: "synthetic",
        }),
      },
      400,
      "invalid-request",
    ],
    ["preview", { path: "/api/v1/sync/apply" }, 404, "not-found"],
    ["preview", { path: "/api/v1/recover/apply" }, 404, "not-found"],
    ["preview", { path: "/api/v1/playground/execute" }, 404, "not-found"],
    ["preview", { path: "/api/v1/config/apply" }, 404, "not-found"],
  ])
    envelope(await f.rpc(role, { token, ...options }), status, { error });
  assert.deepEqual(f.calls, []);
  envelope(await f.rpc("project", { token }), 200, success(project));
  envelope(
    await f.rpc("check", {
      token,
      body: " ".repeat(1022) + "{}",
      headers: { "Content-Type": 'application/json; charset="UTF-8"' },
    }),
    200,
    success({ status: "clean" }),
  );
  envelope(await f.rpc("preview", { token }), 200, success(preview));
  assert.deepEqual(f.calls, ["project", "check", "preview"]);
});

test("single pairing, failed attempts, expiry, idle and absolute expiration", async (t) => {
  const now = performance.now.bind(performance);
  let offset = 0;
  t.mock.method(performance, "now", () => now() + offset);
  const raced = await fixture(t);
  const pairings = await Promise.all([raced.rpc("pair"), raced.rpc("pair")]);
  assert.deepEqual(pairings.map(({ status }) => status).sort(), [200, 401]);
  const idleToken = JSON.parse(
    pairings.find(({ status }) => status === 200).body,
  ).result.token;
  const attempts = await fixture(t);
  for (let i = 0; i < 5; i++)
    envelope(await attempts.rpc("pair", { body: '{"code":"bad"}' }), 401, {
      error: "unauthorized",
    });
  envelope(await attempts.rpc("pair"), 401, { error: "unauthorized" });
  const expiredCode = await fixture(t);
  offset += 60000;
  envelope(await expiredCode.rpc("pair"), 401, { error: "unauthorized" });
  offset += 30 * 60000;
  envelope(await raced.rpc("project", { token: idleToken }), 401, {
    error: "unauthorized",
  });
  const absolute = await fixture(t);
  const token = await pair(absolute);
  for (let i = 0; i < 16; i++) {
    offset += 29 * 60000;
    envelope(await absolute.rpc("project", { token }), 200, success(project));
  }
  offset += 16 * 60000;
  envelope(await absolute.rpc("project", { token }), 401, {
    error: "unauthorized",
  });
  assert.deepEqual(raced.calls, []);
  assert.deepEqual(attempts.calls, []);
  assert.deepEqual(expiredCode.calls, []);
  assert.equal(absolute.calls.length, 16);
});

test(
  "deadline aborts delivery, but the read slot stays occupied until settlement",
  { timeout: 21000 },
  async (t) => {
    const entered = Promise.withResolvers();
    const waiting = Promise.withResolvers();
    const f = await fixture(t, {
      project: ({ signal }) => {
        entered.resolve(signal);
        return waiting.promise;
      },
    });
    const token = await pair(f);
    const reply = f.rpc("project", { token });
    const signal = await entered.promise;
    envelope(await f.rpc("check", { token }), 429, { error: "busy" });
    envelope(await reply, 504, { error: "deadline" });
    assert.equal(signal.aborted, true);
    envelope(await f.rpc("check", { token }), 429, { error: "busy" });
    assert.deepEqual(f.calls, ["project"]);
    waiting.reject(new Error("late read failure"));
    await setImmediate();
    envelope(
      await f.rpc("check", { token }),
      200,
      success({ status: "clean" }),
    );
  },
);

test("disconnect and shutdown abort service, and close does not await the callback", async (t) => {
  const f = await fixture(t);
  const firstToken = await pair(f);
  await f.close();
  const entered = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const g = await fixture(t, {
    project: ({ signal }) => {
      entered.resolve(signal);
      return waiting.promise;
    },
  });
  envelope(await g.rpc("project", { token: firstToken }), 401, {
    error: "unauthorized",
  });
  const token = await pair(g);
  const client = request(`${g.origin}${paths.project}`, {
    headers: { Authorization: `Bearer ${token}`, "X-Frontspan-RPC": "1" },
  });
  client.on("error", () => {});
  client.end();
  const signal = await entered.promise;
  const aborted = once(signal, "abort");
  client.destroy();
  await aborted;
  envelope(await g.rpc("check", { token }), 429, { error: "busy" });
  g.controller.abort();
  assert.equal(g.close(), g.close());
  await g.close();
  await assert.rejects(g.rpc("project", { token }));
  const next = await fixture(t);
  const nextToken = await pair(next);
  envelope(await next.rpc("check", { token: nextToken }), 429, {
    error: "busy",
  });
  waiting.resolve(success(project));
  await setImmediate();
  envelope(
    await next.rpc("check", { token: nextToken }),
    200,
    success({ status: "clean" }),
  );
});

test("service faults, invalid output, extra fields and encoded overflow are safe", async (t) => {
  let output = {
    ok: false,
    reason: "evidence-unavailable",
    diagnostics: [{ code: "EVIDENCE_UNAVAILABLE", severity: "error" }],
  };
  const f = await fixture(t, {
    project: () => output,
    check: () => {
      throw new Error("synthetic internal marker");
    },
  });
  const token = await pair(f);
  envelope(await f.rpc("project", { token }), 403, output);
  output = success({
    ...project,
    path: "synthetic internal marker",
    toJSON() {
      assert.fail("not a wire field");
    },
  });
  envelope(await f.rpc("project", { token }), 200, success(project));
  output = success({ ...project, resources: [{ id: "/invalid/path" }] });
  envelope(await f.rpc("project", { token }), 500, { error: "internal" });
  output = success({
    ...project,
    resources: Array(6000).fill({ id: "s".repeat(63) }),
  });
  envelope(await f.rpc("project", { token }), 422, {
    error: "response-too-large",
  });
  envelope(await f.rpc("check", { token }), 500, { error: "internal" });
});

test("packaged manifest assets only, strict headers and symlink rejection", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "frontspan-assets-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const staticRoot = join(root, "static");
  const directory = pathToFileURL(`${staticRoot}/`);
  await mkdir(join(staticRoot, "assets"), { recursive: true });
  await writeFile(
    join(root, "project-config.json"),
    "synthetic project marker",
  );
  const entry = "assets/app-12345678.js";
  await writeFile(join(staticRoot, "index.html"), "<!doctype html>");
  await writeFile(join(staticRoot, "manifest.json"), JSON.stringify([entry]));
  await writeFile(join(staticRoot, entry), "/* inert packaged fixture */");
  await writeFile(
    join(staticRoot, "assets/secret-87654321.js"),
    "not in manifest",
  );
  await writeFile(join(staticRoot, `${entry}.map`), "synthetic source marker");
  const f = await fixture(t, {}, await loadAssets(directory));
  const index = await exchange(f.origin, "/", "GET", {});
  assert.equal(index.status, 200);
  assert.equal(index.headers["cache-control"], "no-store");
  assert.equal(index.headers["referrer-policy"], "no-referrer");
  assert.equal(index.headers["x-content-type-options"], "nosniff");
  assert.match(
    index.headers["content-security-policy"],
    /frame-ancestors 'none'/,
  );
  assert.doesNotMatch(
    index.headers["content-security-policy"],
    /unsafe-inline|unsafe-eval/,
  );
  assert.equal(
    (await exchange(f.origin, `/${entry}`, "GET", {})).body,
    "/* inert packaged fixture */",
  );
  for (const path of [
    "/assets/secret-87654321.js",
    "/manifest.json",
    `/${entry}.map`,
    "/assets/%2e%2e/index.html",
    "/project-config.json",
    "/../project-config.json",
    "/%2e%2e/project-config.json",
    "/assets/%2fproject-config.json",
  ]) {
    envelope(await exchange(f.origin, path, "GET", {}), 404, {
      error: "not-found",
    });
  }
  assert.deepEqual(f.calls, []);
  await writeFile(
    join(staticRoot, "manifest.json"),
    JSON.stringify([`${entry}.map`]),
  );
  await assert.rejects(loadAssets(directory), /Invalid Studio asset manifest/);
  await writeFile(join(staticRoot, "manifest.json"), JSON.stringify([entry]));
  for (const directive of [
    "//# sourceMappingURL=data:application/json;base64,c3ludGhldGlj",
    `//# sourceMappingURL=${entry}.map`,
    "// @\u00a0sourceMappingURL\u2003=data:application/json;base64,c3ludGhldGlj",
  ]) {
    await writeFile(
      join(staticRoot, entry),
      `/* inert packaged fixture */\n${directive}`,
    );
    await assert.rejects(
      loadAssets(directory),
      /Source maps are not permitted/,
    );
  }
  await writeFile(
    join(staticRoot, entry),
    Buffer.from("/* alternate encoding */", "utf16le"),
  );
  await assert.rejects(
    loadAssets(directory),
    /Invalid Studio text asset encoding/,
  );
  await writeFile(join(staticRoot, entry), Buffer.from([0xff]));
  await assert.rejects(
    loadAssets(directory),
    /Invalid Studio text asset encoding/,
  );
  const stylesheet = "assets/app-12345678.css";
  await writeFile(
    join(staticRoot, "manifest.json"),
    JSON.stringify([stylesheet]),
  );
  await writeFile(
    join(staticRoot, stylesheet),
    "/*# sourceMappingURL=data:application/json;base64,c3ludGhldGlj */",
  );
  await assert.rejects(loadAssets(directory), /Source maps are not permitted/);
  await writeFile(
    join(staticRoot, "manifest.json"),
    JSON.stringify(["assets/../index.html"]),
  );
  await assert.rejects(loadAssets(directory));
  try {
    await symlink(
      "../../project-config.json",
      join(staticRoot, "assets/link-87654321.js"),
      "file",
    );
  } catch (error) {
    if (error.code !== "EPERM") throw error;
    t.diagnostic("Symlink creation unavailable on this host");
    return;
  }
  await writeFile(
    join(staticRoot, "manifest.json"),
    JSON.stringify(["assets/link-87654321.js"]),
  );
  await assert.rejects(loadAssets(directory));
});

test("ephemeral IPv4 listener, port conflict, failed launch and abort while launching", async (t) => {
  const existing = createServer((_req, res) => res.end("existing"));
  t.after(() => existing.close());
  existing.listen(0, "127.0.0.1");
  await once(existing, "listening");
  const port = existing.address().port;
  const controller = new globalThis.AbortController();
  const options = {
    service: {},
    signal: controller.signal,
    launch: () => assert.fail("not launched on conflict"),
  };
  await assert.rejects(startHttp({ ...options, port }, new Map()), {
    code: "EADDRINUSE",
  });
  assert.equal(
    (await exchange(`http://127.0.0.1:${port}`, "/", "GET", {})).body,
    "existing",
  );
  let failedOrigin;
  await assert.rejects(
    startHttp(
      {
        ...options,
        launch: ({ origin }) => {
          failedOrigin = origin;
          throw new Error("synthetic launch failure");
        },
      },
      new Map(),
    ),
    /synthetic launch failure/,
  );
  assert.match(failedOrigin, /^http:\/\/127\.0\.0\.1:\d+$/);
  await assert.rejects(exchange(failedOrigin, "/", "GET", {}));
  let abortedOrigin;
  await assert.rejects(
    startHttp(
      {
        ...options,
        launch: ({ origin }) => {
          abortedOrigin = origin;
          controller.abort();
          return new Promise(() => {});
        },
      },
      new Map(),
    ),
    { name: "AbortError" },
  );
  await assert.rejects(exchange(abortedOrigin, "/", "GET", {}));
});

test(
  "incomplete headers and oversized headers release sockets without dispatch",
  { timeout: 8000 },
  async (t) => {
    const f = await fixture(t);
    const token = await pair(f);
    const port = Number(new URL(f.origin).port);
    const incomplete = connect(port, "127.0.0.1");
    t.after(() => incomplete.destroy());
    await once(incomplete, "connect");
    incomplete.write("GET /api/v1/project HTTP/1.1\r\n");
    const closed = once(incomplete, "close");
    await assert.rejects(
      f.rpc("project", { token, headers: { "X-Synthetic": "a".repeat(8192) } }),
    );
    await closed;
    assert.deepEqual(f.calls, []);
    envelope(await f.rpc("project", { token }), 200, success(project));
  },
);

test(
  "connection cap and slow body fail closed, then admit a fresh read",
  { timeout: 9500 },
  async (t) => {
    const f = await fixture(t);
    const token = await pair(f);
    const port = Number(new URL(f.origin).port);
    const idle = Array.from({ length: 15 }, () => connect(port, "127.0.0.1"));
    const draining = Promise.all(idle.map((socket) => once(socket, "close")));
    t.after(() => idle.forEach((socket) => socket.destroy()));
    await Promise.all(idle.map((socket) => once(socket, "connect")));
    const bodyResponse = Promise.withResolvers();
    const req = request(
      `${f.origin}${paths.check}`,
      {
        method: "POST",
        agent: false,
        headers: {
          Origin: f.origin,
          "Content-Type": "application/json",
          "Content-Length": 2,
          Authorization: `Bearer ${token}`,
          "X-Frontspan-RPC": "1",
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.once("end", () =>
          bodyResponse.resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString(),
          }),
        );
        res.once("error", bodyResponse.reject);
      },
    );
    t.after(() => req.destroy());
    req.once("error", bodyResponse.reject);
    await new Promise((resolve) => req.write("{", resolve));
    await assert.rejects(f.rpc("project", { token }));
    envelope(await bodyResponse.promise, 504, { error: "deadline" });
    await draining;
    assert.deepEqual(f.calls, []);
    envelope(await f.rpc("project", { token }), 200, success(project));
  },
);

test("header duplicates are rejected before service dispatch", async (t) => {
  const f = await fixture(t);
  const token = await pair(f);
  envelope(
    await f.rpc("project", {
      token,
      headers: { Origin: [f.origin, f.origin] },
    }),
    400,
    { error: "invalid-request" },
  );
  envelope(
    await f.rpc("project", {
      token,
      headers: { "X-Frontspan-RPC": ["1", "1"] },
    }),
    400,
    { error: "invalid-request" },
  );
  assert.deepEqual(f.calls, []);
});

test("a read that returns after its monotonic deadline cannot send its result", async (t) => {
  const now = performance.now.bind(performance);
  let offset = 0;
  t.mock.method(performance, "now", () => now() + offset);
  let signal;
  const f = await fixture(t, {
    project: (context) => {
      signal = context.signal;
      offset += 15000;
      return success(project);
    },
  });
  const token = await pair(f);
  envelope(await f.rpc("project", { token }), 504, { error: "deadline" });
  assert.equal(signal.aborted, true);
  envelope(await f.rpc("check", { token }), 200, success({ status: "clean" }));
});

test("shutdown cancels a connected client and another module instance cannot dispatch until settlement", async (t) => {
  const entered = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const f = await fixture(t, {
    project: ({ signal }) => {
      entered.resolve(signal);
      return waiting.promise;
    },
  });
  const token = await pair(f);
  const dropped = assert.rejects(f.rpc("project", { token }));
  const signal = await entered.promise;
  assert.equal(signal.aborted, false);
  await f.close();
  await dropped;
  assert.equal(signal.aborted, true);
  const secondModule = await import("../src/http.mjs?separate-instance");
  const g = await fixture(t, {}, new Map(), secondModule.startHttp);
  const secondToken = await pair(g);
  envelope(await g.rpc("check", { token: secondToken }), 429, {
    error: "busy",
  });
  assert.deepEqual(g.calls, []);
  waiting.resolve(success(project));
  await setImmediate();
  envelope(
    await g.rpc("check", { token: secondToken }),
    200,
    success({ status: "clean" }),
  );
});

test("worker thread startup is refused before launch", async (t) => {
  const module = new URL("../src/http.mjs", import.meta.url);
  const source = `
    import { parentPort } from "node:worker_threads";
    import { startHttp } from ${JSON.stringify(module.href)};
    try {
      const server = await startHttp({ service: {}, signal: new AbortController().signal, launch() {} }, new Map());
      await server.close();
      parentPort.postMessage("unexpected launch");
    } catch (error) {
      parentPort.postMessage(error.message);
    }
  `;
  const worker = new Worker(
    new URL(`data:text/javascript,${encodeURIComponent(source)}`),
  );
  t.after(() => worker.terminate());
  const [message] = await once(worker, "message");
  assert.equal(message, "Studio requires the Node main thread");
});
