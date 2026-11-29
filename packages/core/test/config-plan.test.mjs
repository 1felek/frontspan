import { createHash } from "node:crypto";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  inspectRevision,
  previewConfigEdit,
  previewMigration,
  resolveConfigPlan,
} from "../src/config-plan.ts";

const digest = (text) =>
  "sha256:" + createHash("sha256").update(text).digest("hex");
const rootFile = "frontspan.config.json",
  profileFile = "frontspan/environments/dev.json";
const rootText = '{ "schemaVersion":1,"project":{"name":"demo"} }\r\n';
const envText = '{"name":"dev","schemaVersion":1}';
const options = { evidence: [] };
let root;
const put = (file, text) => writeFile(join(root, file), text);
const putJSON = (file, value) => put(file, JSON.stringify(value));
const dir = (file) => mkdir(join(root, file), { recursive: true });
const inspect = (o = options) => inspectRevision(root, o);
const preview = (request, o = options) => previewConfigEdit(root, o, request);
const edit = (file, before, text) => ({
  file,
  expectedDigest: digest(before),
  text,
});
const resolve = (plan, o = options) =>
  resolveConfigPlan(root, o, plan, plan.digest);
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "frontspan-plan-"));
  await dir("frontspan/environments");
  await put(rootFile, rootText);
  await put(profileFile, envText);
});
afterEach(async () => rm(root, { recursive: true, force: true }));

test("exact-byte, deterministic, immutable plan; private edits and fresh confirmation", async () => {
  const { documents, revision: baseRevision } = await inspect();
  expect(documents).toContainEqual({
    file: profileFile,
    kind: "environment",
    id: "dev",
    digest: digest(envText),
  });
  const edits = [
    edit(rootFile, rootText, rootText + "\r\n"),
    edit(profileFile, envText, envText + " "),
  ];
  const { plan } = await preview({ baseRevision, edits });
  const { plan: again } = await preview({
    baseRevision,
    edits: edits.reverse(),
  });
  expect(again).toEqual(plan);
  expect(JSON.stringify(plan)).not.toContain("schemaVersion");
  for (const value of [
    documents,
    ...documents,
    plan,
    plan.changes,
    ...plan.changes,
  ])
    expect(Object.isFrozen(value)).toBe(true);
  const trusted = await resolve(plan);
  expect(trusted.edits).toEqual([
    { file: rootFile, before: rootText, after: rootText + "\r\n" },
    { file: profileFile, before: envText, after: envText + " " },
  ]);
  expect(Object.isFrozen(trusted.edits)).toBe(true);
  expect(Object.isFrozen(trusted.edits[0])).toBe(true);
  expect(await trusted.revalidate()).toBeUndefined();
  await expect(resolve({ ...plan })).rejects.toThrow("invalid-plan");
  await expect(
    resolveConfigPlan(root, options, plan, digest("other")),
  ).rejects.toThrow("invalid-plan");
  const foreign = await mkdtemp(join(tmpdir(), "frontspan-foreign-"));
  try {
    await expect(
      resolveConfigPlan(foreign, options, plan, plan.digest),
    ).rejects.toThrow("invalid-plan");
  } finally {
    await rm(foreign, { recursive: true, force: true });
  }
  expect(await readFile(join(root, rootFile), "utf8")).toBe(rootText);
  expect(await readdir(root)).toEqual([rootFile, "frontspan"].sort());
  expect(await readdir(join(root, "frontspan"))).toEqual(["environments"]);
});

test("migration is an explicit no-op; stale non-target document blocks even after resolution", async () => {
  const { revision: baseRevision } = await inspect();
  const migrate = (targetVersion) =>
    previewMigration(root, options, { baseRevision, targetVersion });
  for (const version of [0, 2, "1"])
    expect(await migrate(version)).toMatchObject({ ok: false });
  const { plan } = await migrate(1);
  expect(plan.changes).toEqual([]);
  expect((await resolve(plan)).edits).toEqual([]);
  const request = {
    baseRevision,
    edits: [edit(rootFile, rootText, rootText + " ")],
  };
  const editPlan = (await preview(request)).plan;
  const trusted = await resolve(editPlan);
  await put(profileFile, envText + "\r\n");
  await expect(trusted.revalidate()).rejects.toThrow("stale");
  await expect(resolve(editPlan)).rejects.toThrow("stale");
  expect(await preview(request)).toMatchObject({ ok: false, reason: "stale" });
  expect(await migrate(1)).toMatchObject({ ok: false, reason: "stale" });
  await put(rootFile, rootText.replace('Version":1', 'Version":2'));
  expect(await migrate(1)).toMatchObject({
    ok: false,
    diagnostics: [{ code: "CFG_UNKNOWN_VERSION" }],
  });
  expect(await readdir(join(root, "frontspan"))).toEqual(["environments"]);
});

test("rejects untrusted shapes, non-round-trippable strings, bounds, duplicate targets and relocation", async () => {
  const { revision: baseRevision } = await inspect();
  const good = edit(rootFile, rootText, rootText);
  const badText = [
    "{",
    '"scalar"',
    rootText.replace('"name"', '"name":"other","name"'),
    rootText.replace("demo", "\ud800"),
    rootText + " ".repeat(256 * 1024),
    rootText + "é".repeat(140000),
    rootText.replace('"project"', '"paths":{"resources":".git"},"project"'),
    rootText.replace(
      '"project"',
      '"paths":{"environments":"frontspan/resources"},"project"',
    ),
  ];
  for (const edits of [
    null,
    {},
    Array(1),
    [null],
    [good, good],
    [Object.create(good)],
    [{ ...good, extra: true }],
    [
      {
        ...good,
        get text() {
          throw new Error("should not be read");
        },
      },
    ],
    [{ ...good, expectedDigest: digest("stale") }],
    ...["../escape", "frontspan/absent.json", rootFile.toUpperCase()].map(
      (file) => [{ ...good, file }],
    ),
    ...badText.map((text) => [{ ...good, text }]),
    [edit(profileFile, envText, envText.replace("dev", "prod"))],
  ]) {
    expect(await preview({ baseRevision, edits })).toMatchObject({ ok: false });
  }
  expect(await inspect(null)).toMatchObject({ ok: false });
  expect(await inspect({ evidence: undefined })).toMatchObject({ ok: false });
  expect(await readFile(join(root, rootFile), "utf8")).toBe(rootText);
});

async function policyFixture() {
  const pin = { package: "demo-preset", version: "1.0.0" },
    packageDirectory = "node_modules/demo-preset";
  const preset = JSON.stringify({
    schemaVersion: 1,
    defaults: { timeoutMs: 8000 },
    policy: { maxTimeoutMs: 10000 },
  });
  const evidence = [
    { ...pin, packageDirectory, expectedDigest: digest(preset) },
  ];
  await dir(packageDirectory);
  await dir("frontspan/endpoints/demo");
  await dir("frontspan/resources");
  const manifest = JSON.stringify({
    name: pin.package,
    version: pin.version,
    exports: { "./frontspan-preset.json": "./frontspan-preset.json" },
  });
  await put(packageDirectory + "/package.json", manifest);
  await put(packageDirectory + "/frontspan-preset.json", preset);
  const text = JSON.stringify({
    ...JSON.parse(rootText),
    presets: [pin],
    modules: { bff: true },
  });
  await put(rootFile, text);
  await putJSON("frontspan/resources/demo.json", {
    schemaVersion: 1,
    id: "demo",
    kind: "http",
    contract: { kind: "file", path: "contracts/demo.json" },
    upstream: { baseUrl: { kind: "env", name: "DEMO_URL" } },
  });
  await putJSON("frontspan/endpoints/demo/list.json", {
    schemaVersion: 1,
    id: "demo.list",
    resourceId: "demo",
    domain: "demo",
    name: "list",
    source: { method: "GET", path: "/items" },
    execution: { mode: "proxy", method: "GET", path: "/api/frontspan/items" },
    response: { kind: "data" },
  });
  return { opts: { evidence }, text, manifest, packageDirectory };
}
test("validates the combined overlay, including policies for an unselected environment and frozen pins", async () => {
  const { opts, text } = await policyFixture();
  const { revision: baseRevision } = await inspect(opts);
  const invalid = JSON.stringify({
    ...JSON.parse(envText),
    endpoints: { "demo.list": { policies: { timeoutMs: 10001 } } },
  });
  expect(
    await preview(
      { baseRevision, edits: [edit(profileFile, envText, invalid)] },
      opts,
    ),
  ).toMatchObject({ ok: false, code: "CFG_POLICY_VIOLATION" });
  expect(
    await preview(
      {
        baseRevision,
        edits: [
          edit(
            rootFile,
            text,
            JSON.stringify({ ...JSON.parse(text), presets: [] }),
          ),
        ],
      },
      opts,
    ),
  ).toMatchObject({ ok: false });
  const req = { baseRevision, edits: [edit(rootFile, text, text + " ")] };
  const { plan } = await preview(req, opts);
  const handle = await resolve(plan, opts);
  opts.evidence[0].expectedDigest = digest("other");
  await expect(handle.revalidate()).rejects.toThrow("invalid-plan");
  expect(await readFile(join(root, profileFile), "utf8")).toBe(envText);
});

test("cross-file validation sees all edits together, not a series of intermediate states", async () => {
  const { opts } = await policyFixture();
  const { revision: baseRevision } = await inspect(opts);
  const endpoint = "frontspan/endpoints/demo/list.json",
    resource = "frontspan/resources/demo.json";
  const e = await readFile(join(root, endpoint), "utf8"),
    r = await readFile(join(root, resource), "utf8");
  const selectDirect = edit(
    endpoint,
    e,
    JSON.stringify({ ...JSON.parse(e), execution: { mode: "direct" } }),
  );
  const enableDirect = edit(
    resource,
    r,
    JSON.stringify({
      ...JSON.parse(r),
      direct: {
        allowed: true,
        publicBaseUrl: { kind: "literal", value: "https://public.example/" },
      },
    }),
  );
  expect(
    await preview({ baseRevision, edits: [selectDirect] }, opts),
  ).toMatchObject({
    ok: false,
    diagnostics: [{ code: "CFG_DIRECT_NOT_ALLOWED" }],
  });
  const result = await preview(
    { baseRevision, edits: [selectDirect, enableDirect] },
    opts,
  );
  expect(result.ok).toBe(true);
  expect((await resolve(result.plan, opts)).edits).toHaveLength(2);
  expect(await readFile(join(root, resource), "utf8")).toBe(r);
});

test("preset manifest, lock and lock-pinned snapshot bytes invalidate a plan without following raw source paths", async () => {
  const { opts, manifest, packageDirectory, text } = await policyFixture();
  await dir("contracts");
  // A raw contract is not approved as snapshot input. Invalid UTF-8 is fine here.
  await put("contracts/demo.json", new Uint8Array([255]));
  const snap = '{"synthetic":1}',
    snapshotDigest = digest(snap);
  const lock = JSON.stringify({
    lockVersion: 1,
    resources: { demo: { snapshotDigest } },
  });
  const snapDir = "frontspan/contracts/.snapshots/demo";
  const file = snapDir + "/" + snapshotDigest.slice(7) + ".json";
  await dir(snapDir);
  await put(file, snap);
  await put("frontspan/frontspan.lock.json", lock);
  const { revision: baseRevision } = await inspect(opts);
  const { plan } = await preview(
    { baseRevision, edits: [edit(rootFile, text, text + " ")] },
    opts,
  );
  const handle = await resolve(plan, opts);
  for (const [path, before] of [
    [packageDirectory + "/package.json", manifest],
    ["frontspan/frontspan.lock.json", lock],
    [file, snap],
  ]) {
    await put(path, before + " ");
    await expect(handle.revalidate()).rejects.toThrow();
    await put(path, before);
    await handle.revalidate();
  }
  await rm(join(root, file));
  await symlink(join(root, "contracts/demo.json"), join(root, file));
  expect(await inspect(opts)).toMatchObject({
    ok: false,
    code: "CFG_INVALID_PATH",
  });
  await rm(join(root, file));
  await put(file, snap);
  await putJSON("frontspan/frontspan.lock.json", {
    lockVersion: 1,
    resources: { demo: { snapshotDigest: "../../.env" } },
  });
  expect(await inspect(opts)).toMatchObject({ ok: false });
});

test("hard links and protected authored directories cannot mint a plan", async () => {
  await link(join(root, rootFile), join(root, "unrelated"));
  expect(await inspect()).toMatchObject({ ok: false });
  await rm(join(root, "unrelated"));
  for (const resources of [
    ".git",
    "node_modules",
    "frontspan/contracts",
    "frontspan/.env",
  ]) {
    await putJSON(rootFile, { ...JSON.parse(rootText), paths: { resources } });
    expect(await inspect()).toMatchObject({ ok: false });
  }
});
