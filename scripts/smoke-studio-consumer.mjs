import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import { URL } from "node:url";

function withDeadline(promise, message, ms = 10_000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export function cliEnv() {
  const env = { ...process.env };
  delete env.FRONTSPAN_ENV;
  return env;
}

export function smokeStudioRefusal(bin, cwd, project, expected) {
  const codes = Array.isArray(expected) ? expected : [expected];
  const label = codes.join(" or ");
  const result = spawnSync(bin, ["--cwd", project, "studio", "--no-open"], {
    cwd,
    env: cliEnv(),
    encoding: "utf8",
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 2, `expected ${label} exit status`);
  assert.equal(result.stdout.length, 0, `unexpected launch output (${label})`);
  const code = /^(STUDIO_[A-Z_]+): [^\r\n]+\r?\n(?![\s\S])/u.exec(
    result.stderr,
  )?.[1];
  assert(codes.includes(code), `expected a single ${label} diagnostic`);
  assert(
    !result.stderr.includes("synthetic-studio-load-failure"),
    "unredacted load error",
  );
  return code;
}

// Output may contain a live pairing secret. Never attach it to assertion errors.
function readLaunch(child) {
  return new Promise((resolve, reject) => {
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (output.length + chunk.length > 1024) {
        reject(new Error("Unexpected volume of Studio launch output"));
        return;
      }
      output += chunk;
      const match =
        /^Studio: (http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4}))\r?\nPairing code: ([A-Za-z0-9_-]{22,128})\r?\n$/u.exec(
          output,
        );
      if (match) {
        if (Number(match[2]) > 65535 || new URL(match[1]).origin !== match[1]) {
          reject(new Error("Expected a canonical loopback origin"));
          return;
        }
        resolve({ origin: match[1], code: match[3] });
      }
    });
  });
}

function makeProject(project) {
  const documents = {
    "frontspan.config.json": {
      schemaVersion: 1,
      project: { name: "synthetic-studio" },
      modules: { bff: true },
    },
    "frontspan/resources/catalog.json": {
      schemaVersion: 1,
      id: "catalog",
      kind: "http",
      contract: { kind: "file", path: "contracts/catalog.json" },
      upstream: { baseUrl: { kind: "env", name: "CATALOG_URL" } },
    },
    "frontspan/endpoints/catalog/list.json": {
      schemaVersion: 1,
      id: "catalog.list",
      resourceId: "catalog",
      domain: "catalog",
      name: "listCatalog",
      source: { method: "GET", path: "/items" },
      execution: { mode: "proxy", method: "GET", path: "/api/frontspan/items" },
      response: { kind: "data" },
    },
    "frontspan/environments/dev.json": { schemaVersion: 1, name: "dev" },
  };
  for (const dir of ["resources", "endpoints/catalog", "environments"])
    mkdirSync(join(project, "frontspan", dir), { recursive: true });
  for (const [path, doc] of Object.entries(documents))
    writeFileSync(join(project, path), JSON.stringify(doc));
}

function snapshot(project) {
  return readdirSync(project, { recursive: true, withFileTypes: true })
    .map((entry) => {
      assert(
        entry.isDirectory() || entry.isFile(),
        "unexpected project entry type",
      );
      const path = join(entry.parentPath, entry.name);
      return [path, entry.isFile() ? readFileSync(path, "utf8") : null];
    })
    .sort(([a], [b]) => a.localeCompare(b));
}

export async function smokeStudio(bin, cwd, project) {
  makeProject(project);
  const before = snapshot(project);
  const child = spawn(
    bin,
    ["--cwd", project, "--env", "dev", "studio", "--no-open"],
    {
      cwd,
      env: cliEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderrBytes = 0;
  child.stderr.on("data", (chunk) => {
    stderrBytes += chunk.length;
  });
  const closed = new Promise((resolve) => {
    let spawnError;
    child.once("error", (error) => {
      spawnError = error.code;
    });
    child.once("close", (status, signal) =>
      resolve({ status, signal, spawnError }),
    );
  });
  try {
    const { origin, code } = await withDeadline(
      Promise.race([
        readLaunch(child),
        closed.then(({ status, signal, spawnError }) => {
          throw new Error(
            `Studio exited before launch (${spawnError ?? signal ?? status})`,
          );
        }),
      ]),
      "No safe loopback origin and pairing code received from the installed CLI",
    );
    const request = (path, options) =>
      globalThis.fetch(`${origin}${path}`, {
        ...options,
        redirect: "error",
        signal: globalThis.AbortSignal.timeout(5_000),
      });
    async function rpc(path, status, { body, token } = {}) {
      const headers = { "X-Frontspan-RPC": "1", Origin: origin };
      if (token) headers.Authorization = `Bearer ${token}`;
      if (body) headers["Content-Type"] = "application/json";
      const response = await request(`/api/v1/${path}`, {
        headers,
        method: body ? "POST" : "GET",
        body: body && JSON.stringify(body),
      });
      assert.equal(response.status, status, `Studio RPC ${path}`);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const envelope = await response.json().catch(() => {
        throw new Error(`Studio RPC ${path} did not return JSON`);
      });
      assert(
        envelope?.schemaVersion === 1,
        `Studio RPC ${path} returned an invalid envelope`,
      );
      return envelope.result;
    }

    // This build ships a static bootstrap, not the browser application.
    const bootstrap = await request("/");
    assert.equal(bootstrap.status, 200);
    assert.match(bootstrap.headers.get("content-type") ?? "", /^text\/html\b/u);
    assert.match(
      await bootstrap.text(),
      /<title>[^<]*Frontspan Studio[^<]*<\/title>/iu,
    );
    assert.deepEqual(await rpc("project", 401), { error: "unauthorized" });
    const pair = await rpc("pair", 200, { body: { code } });
    assert(
      typeof pair?.token === "string" && pair.token.length >= 43,
      "invalid pairing response",
    );
    const replay = await rpc("pair", 401, { body: { code } });
    assert(
      replay?.error === "unauthorized" && Object.keys(replay).length === 1,
      "pairing code was not refused on replay",
    );
    const { token } = pair;
    assert.deepEqual(await rpc("project", 200, { token }), {
      ok: true,
      data: {
        configVersion: 1,
        profile: "dev",
        resources: [{ id: "catalog" }],
        endpoints: [
          { id: "catalog.list", resourceId: "catalog", mode: "proxy" },
        ],
        diagnostics: [],
      },
    });
    for (const path of ["check", "sync/preview"]) {
      assert.deepEqual(await rpc(path, 403, { token, body: {} }), {
        ok: false,
        reason: "evidence-unavailable",
        diagnostics: [{ code: "EVIDENCE_UNAVAILABLE", severity: "error" }],
      });
    }
    assert(child.kill("SIGTERM"), "Studio exited before shutdown");
    assert.deepEqual(await withDeadline(closed, "Studio did not shut down"), {
      status: 0,
      signal: null,
      spawnError: undefined,
    });
    assert.equal(stderrBytes, 0, "unexpected Studio stderr");
    assert.deepEqual(snapshot(project), before, "Studio modified the project");
  } finally {
    if (
      child.exitCode === null &&
      child.signalCode === null &&
      child.pid !== undefined
    ) {
      child.kill("SIGKILL");
      await withDeadline(closed, "Could not clean up Studio process");
    }
  }
}
