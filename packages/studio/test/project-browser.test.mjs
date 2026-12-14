import assert from "node:assert/strict";
import test from "node:test";
import {
  createProjectClient,
  takeLaunchCode,
} from "../src/browser/project-client.ts";
import {
  createProjectStub,
  demoCode,
  demoProject,
} from "../src/browser/project-stub.ts";

const envelope = (result, status, schemaVersion = 1) =>
  globalThis.Response.json({ schemaVersion, result }, { status });

function record(fetch) {
  const calls = [];
  const client = createProjectClient((path, init) => {
    calls.push({ path, init });
    return fetch(path, init);
  });
  return { client, calls };
}

test("consumes a launch fragment and removes it before returning a code", () => {
  for (const [hash, expected] of [
    [`#${demoCode}`, demoCode],
    ["#%", undefined],
    ["#unknown", undefined],
    ["", undefined],
  ]) {
    const calls = [];
    assert.equal(
      takeLaunchCode({ hash }, { replaceState: (...args) => calls.push(args) }),
      expected,
    );
    assert.deepEqual(calls, hash ? [[null, "", "/"]] : []);
  }
});

test("pairs once, reads only on explicit refresh, and does not carry a session into a new client", async () => {
  const { client, calls } = record(createProjectStub());
  assert.deepEqual(await client.refresh(), { error: "unauthorized" });
  assert.equal(calls.length, 0);
  assert.deepEqual(await client.pair(demoCode), { paired: true });
  assert.deepEqual(
    calls.map(({ path }) => path),
    ["/api/v1/pair"],
  );
  assert.deepEqual(calls[0].init.headers, {
    "X-Frontspan-RPC": "1",
    "Content-Type": "application/json",
  });
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.body, JSON.stringify({ code: demoCode }));
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await client.refresh(), { ok: true, data: demoProject });
  assert.deepEqual(
    calls.map(({ path }) => path),
    ["/api/v1/pair", "/api/v1/project", "/api/v1/project"],
  );
  for (const { init } of calls) {
    assert.equal(init.mode, "same-origin");
    assert.equal(init.credentials, "omit");
    assert.equal(init.cache, "no-store");
    assert.equal(init.redirect, "error");
    assert.equal(init.referrerPolicy, "no-referrer");
  }
  for (const { init } of calls.slice(1)) {
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    assert.deepEqual(init.headers, {
      "X-Frontspan-RPC": "1",
      Authorization: `Bearer ${"f".repeat(64)}`,
    });
  }
  const freshPage = createProjectClient(() =>
    assert.fail("unpaired client cannot issue a read"),
  );
  assert.deepEqual(await freshPage.refresh(), { error: "unauthorized" });
});

test("keeps service refusals distinct from transport failures and clears an expired session", async () => {
  const refusal = {
    ok: false,
    reason: "evidence-unavailable",
    diagnostics: [{ code: "EVIDENCE_UNAVAILABLE", severity: "error" }],
  };
  const stub = createProjectStub(refusal);
  let expired = false;
  const { client, calls } = record((path, init) =>
    expired ? envelope({ error: "unauthorized" }, 401) : stub(path, init),
  );
  await client.pair(demoCode);
  assert.deepEqual(await client.refresh(), refusal);
  expired = true;
  assert.deepEqual(await client.refresh(), { error: "unauthorized" });
  assert.deepEqual(await client.refresh(), { error: "unauthorized" });
  assert.equal(calls.length, 3);
});

test("handles malformed or unavailable replies without surfacing response or exception text", async () => {
  const valid = { ok: true, data: demoProject };
  const stub = createProjectStub();
  const replies = [
    () => envelope(valid, 200, 2),
    () => envelope(valid, 422),
    () =>
      envelope(
        {
          ok: true,
          data: {
            ...demoProject,
            diagnostics: [
              {
                code: "CONFIG_INVALID",
                severity: "error",
                message: "Unapproved text",
              },
            ],
          },
        },
        200,
      ),
    () => new globalThis.Response("not JSON"),
    () => {
      throw new Error("Connection details");
    },
    () => envelope({ error: "busy" }, 429),
  ];
  const { client, calls } = record((path, init) =>
    path === "/api/v1/pair" ? stub(path, init) : replies.shift()(),
  );
  await client.pair(demoCode);
  for (let i = 0; i < 5; i++)
    assert.deepEqual(await client.refresh(), { error: "unavailable" });
  assert.deepEqual(await client.refresh(), { error: "busy" });
  assert.equal(calls.length, 7);
});

test("a refused or malformed pairing is not retried and never enables project reads", async () => {
  for (const reply of [
    () => envelope({ error: "unauthorized" }, 401),
    () => envelope({ token: "incomplete" }, 200),
  ]) {
    const { client, calls } = record(reply);
    assert.ok("error" in (await client.pair(demoCode)));
    assert.deepEqual(await client.refresh(), { error: "unauthorized" });
    assert.equal(calls.length, 1);
  }
});

test("accepts a default profile and empty project lists", async () => {
  const empty = {
    ok: true,
    data: {
      configVersion: 1,
      profile: null,
      resources: [],
      endpoints: [],
      diagnostics: [],
    },
  };
  const client = createProjectClient(createProjectStub(empty));
  await client.pair(demoCode);
  assert.deepEqual(await client.refresh(), empty);
});
