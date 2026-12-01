import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { env as parentEnv, execPath } from "node:process";
import { fileURLToPath, URL } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";

const bin = fileURLToPath(new URL("../bin/frontspan.mjs", import.meta.url));
const offlineGuard = fileURLToPath(
  new URL("./fixtures/offline-guard.mjs", import.meta.url),
);
const rootFile = "frontspan.config.json";
const rootConfig = { schemaVersion: 1, project: { name: "synthetic-store" } };
const malformed = '{"synthetic-private-payload":';
const executionMarker = "FRONTSPAN_TEST_PROJECT_EXECUTED";
const systemEnv = Object.fromEntries(
  Object.entries(parentEnv).filter(([key]) =>
    /^(systemroot|windir)$/i.test(key),
  ),
);
let projectRoot;

async function put(relativePath, value) {
  const path = join(projectRoot, relativePath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value));
}

beforeEach(async () => {
  projectRoot = await mkdtemp(
    join(await realpath(tmpdir()), "frontspan-cli-test-"),
  );
});

afterEach(async () => {
  await rm(projectRoot, { recursive: true, force: true });
});

function run(args, { cwd = projectRoot, env = {} } = {}) {
  const result = spawnSync(
    execPath,
    [
      // Read-only: do not grant filesystem writes or child-process execution.
      "--permission",
      "--allow-fs-read=*",
      "--import",
      offlineGuard,
      bin,
      ...args,
    ],
    {
      cwd,
      env: { ...systemEnv, ...env },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 5_000,
      killSignal: "SIGKILL",
      maxBuffer: 1024 * 1024,
    },
  );
  if (result.error) throw result.error;
  expect(result.signal).toBeNull();
  const { status, stdout, stderr } = result;
  const output = stdout + stderr;
  expect(output).not.toContain("FRONTSPAN_TEST_NETWORK_ATTEMPT");
  expect(output).not.toContain(executionMarker);
  return { status, stdout, output };
}

function runJson(args, command, status, options) {
  const result = run([...args, "--json"], options);
  expect(result.status, result.output).toBe(status);
  // Parsing the whole stream rejects banners, extra records, and progress on stdout.
  const json = JSON.parse(result.stdout);
  expect(json).toMatchObject({
    schemaVersion: 1,
    ok: status === 0,
    command,
    diagnostics: expect.any(Array),
  });
  return { ...result, json };
}

function expectProfile(json, profile) {
  expect(json).toEqual({
    schemaVersion: 1,
    ok: true,
    command: "validate",
    diagnostics: [],
    data: { profile },
  });
}

function expectUsage(text) {
  for (const word of [
    "frontspan",
    "doctor",
    "validate",
    "init",
    "create",
    "add",
  ]) {
    expect(text).toMatch(new RegExp(`\\b${word}\\b`));
  }
}

test.each([
  { label: "no command", args: [] },
  { label: "--help", args: ["--help"] },
  { label: "help", args: ["help"] },
])("$label prints built-in help with an invalid project", async ({ args }) => {
  await writeFile(join(projectRoot, rootFile), malformed);

  const result = run(args);
  expect(result.status, result.output).toBe(0);
  expectUsage(result.stdout);

  const { json } = runJson(args, "help", 0);
  expect(json.diagnostics).toEqual([]);
  expectUsage(json.data.text);
});

test("validate help describes the command and its global options", () => {
  const { json } = runJson(["validate", "--help"], "help", 0);
  expect(json.data.text).toContain("Usage: frontspan validate");
  expect(json.data.text).toContain("--cwd <project-root>");
  expect(runJson(["help", "validate"], "help", 0).json).toEqual(json);
});

test("--version reports the package version without a project", () => {
  const result = run(["--version"]);
  expect(result.status, result.output).toBe(0);
  expect(result.stdout.trim()).toBe("0.0.0");

  const { json } = runJson(["--version"], "version", 0);
  expect(json.diagnostics).toEqual([]);
  expect(json.data).toEqual({ version: "0.0.0" });
});

test("validate uses the current directory exactly unless --cwd selects a root", async () => {
  await put(rootFile, rootConfig);
  const cwd = join(projectRoot, "nested");
  await mkdir(cwd);

  const { json } = runJson(["validate"], "validate", 2, { cwd });
  expect(json.diagnostics).toContainEqual(
    expect.objectContaining({ code: "CFG_MISSING_ROOT" }),
  );
  expectProfile(
    runJson(["validate", "--cwd", projectRoot], "validate", 0, { cwd }).json,
    null,
  );
  expectProfile(
    runJson(["--cwd", "..", "validate"], "validate", 0, { cwd }).json,
    null,
  );
});

test("an empty explicit root does not fall back to the invoking directory", async () => {
  await put(rootFile, rootConfig);
  const { json } = runJson(["validate", "--cwd="], "cli", 2);
  expect(json.diagnostics).toMatchObject([{ code: "CLI_USAGE" }]);
});

test.each(["--cwd", "--env"])(
  "an incomplete %s still reports a JSON usage error with --json on either side",
  async (option) => {
    await put(rootFile, rootConfig);
    await put(`--json/${rootFile}`, rootConfig);
    for (const args of [
      ["--json", option],
      [option, "--json"],
      [option, "--json", `${option}=later-value`],
    ]) {
      const { status, stdout, output } = run(["validate", ...args]);
      expect(status, output).toBe(2);
      expect(JSON.parse(stdout)).toMatchObject({
        schemaVersion: 1,
        ok: false,
        command: "cli",
        diagnostics: [{ code: "CLI_USAGE" }],
      });
    }
  },
);

test("an option-like root can still be set explicitly with --cwd=", async () => {
  await put(`--json/${rootFile}`, rootConfig);
  expectProfile(
    runJson(["validate", "--cwd=--json"], "validate", 0).json,
    null,
  );
});

test.each([
  { label: "base config", args: [], env: {}, profile: null },
  {
    label: "NODE_ENV alone",
    args: [],
    env: { NODE_ENV: "dev" },
    profile: null,
  },
  { label: "--env", args: ["--env", "dev"], env: {}, profile: "dev" },
  {
    label: "FRONTSPAN_ENV",
    args: [],
    env: { FRONTSPAN_ENV: "dev" },
    profile: "dev",
  },
  {
    label: "matching selections",
    args: ["--env", "dev"],
    env: { FRONTSPAN_ENV: "dev" },
    profile: "dev",
  },
])("validate handles $label", async ({ args, env, profile }) => {
  await put(rootFile, rootConfig);
  await put("frontspan/environments/dev.json", {
    schemaVersion: 1,
    name: "dev",
  });

  expectProfile(
    runJson(["validate", ...args], "validate", 0, { env }).json,
    profile,
  );
});

test("validate rejects disagreement between two valid profile selections without revealing the input", async () => {
  const other = "synthetic-private-profile";
  await put(rootFile, rootConfig);
  for (const name of ["dev", other]) {
    await put(`frontspan/environments/${name}.json`, {
      schemaVersion: 1,
      name,
    });
  }

  const { json, output } = runJson(
    ["validate", "--env", "dev"],
    "validate",
    2,
    {
      env: { FRONTSPAN_ENV: other },
    },
  );
  expect(json.diagnostics).toContainEqual(
    expect.objectContaining({ code: "CFG_PROFILE_INVALID" }),
  );
  expect(output).not.toContain(other);
});

test.each([
  ["flag", ["validate", "--synthetic-private-flag"]],
  ["argument", ["validate", "synthetic-private-argument"]],
  ["command", ["synthetic-private-command"]],
  ["help target", ["help", "synthetic-private-help-target"]],
  ["help flag", ["help", "validate", "--synthetic-private-flag"]],
  ["help argument", ["help", "validate", "synthetic-private-argument"]],
])(
  "rejects an unknown %s without reflecting parser inputs",
  async (_label, args) => {
    await put(rootFile, rootConfig);

    const { json, output } = runJson(args, "cli", 2);
    expect(json.diagnostics).toMatchObject([
      { code: "CLI_USAGE", message: expect.any(String) },
    ]);
    expect(output).not.toContain("synthetic-private-");

    const human = run(args);
    expect(human.status, human.output).toBe(2);
    expect(human.output).not.toContain("synthetic-private-");
  },
);

test.each(["validate", "doctor"])(
  "%s rejects malformed JSON with redacted diagnostics",
  async (command) => {
    await writeFile(join(projectRoot, rootFile), malformed);

    const { json, output } = runJson([command], command, 2);
    expect(json.diagnostics).toContainEqual(
      expect.objectContaining({ code: "CFG_INVALID_JSON" }),
    );
    expect(output).not.toContain("synthetic-private-payload");
    expect(output).not.toContain(projectRoot);
    expect(await readFile(join(projectRoot, rootFile), "utf8")).toBe(malformed);
  },
);

test("validate fails closed on a locally installed preset without trusted evidence", async () => {
  const pin = { package: "synthetic-preset", version: "1.0.0" };
  const presetDir = `node_modules/${pin.package}`;
  const presetFile = "frontspan-preset.json";
  await put(rootFile, { ...rootConfig, presets: [pin] });
  await put(`${presetDir}/package.json`, {
    name: pin.package,
    version: pin.version,
    exports: { [`./${presetFile}`]: `./${presetFile}` },
  });
  await put(`${presetDir}/${presetFile}`, {
    schemaVersion: 1,
    defaults: {},
    policy: {},
  });

  const { json } = runJson(["validate"], "validate", 2);
  expect(json.diagnostics).toContainEqual(
    expect.objectContaining({ code: "CFG_PRESET_EVIDENCE" }),
  );
});

async function writeNextProject() {
  await put("package.json", {
    name: "synthetic-app",
    dependencies: { next: "^16.0.0", "@frontspan/core": "0.0.0" },
    scripts: { test: "synthetic-private-never-execute" },
  });
  await put("node_modules/next/package.json", {
    name: "next",
    version: "16.2.3",
  });
  await put("node_modules/@frontspan/core/package.json", {
    name: "@frontspan/core",
    version: "0.0.0",
  });
  await put("package-lock.json", { lockfileVersion: 3 });
  await mkdir(join(projectRoot, "src/app"), { recursive: true });
}

test.each([
  { command: "init", args: ["init"], code: "MODULE_UNAVAILABLE" },
  {
    command: "create",
    args: ["create", "synthetic-child"],
    code: "TEMPLATE_UNAVAILABLE",
  },
  { command: "add", args: ["add", "query"], code: "MODULE_UNAVAILABLE" },
])(
  "the built binary reports unavailable scaffold assets for $command without mutation",
  async ({ command, args, code }) => {
    if (command !== "create") await writeNextProject();
    if (command === "add") await put(rootFile, rootConfig);
    const before = (await readdir(projectRoot, { recursive: true })).sort();
    const { json, output } = runJson(args, command, 2);
    expect(json).toMatchObject({ status: "blocked" });
    expect(json.diagnostics).toContainEqual(expect.objectContaining({ code }));
    expect(json).not.toHaveProperty("planDigest");
    expect(output).not.toContain(projectRoot);
    expect((await readdir(projectRoot, { recursive: true })).sort()).toEqual(
      before,
    );
  },
);

test("the executable rejects unpaired approval and does not accept installation flags", () => {
  for (const args of [
    ["init", "--apply"],
    ["create", "../synthetic"],
    ["add", "query", "--install"],
  ]) {
    const { json } = runJson(args, "cli", 2);
    expect(json.diagnostics).toMatchObject([{ code: "CLI_USAGE" }]);
  }
});

test("doctor reports config and installation problems together without exposing manifest data", async () => {
  await writeNextProject();
  await put("node_modules/@frontspan/core/package.json", {
    name: "@frontspan/core",
    version: "0.1.0",
  });
  await writeFile(join(projectRoot, "pnpm-lock.yaml"), "synthetic-lock");
  await writeFile(join(projectRoot, rootFile), malformed);
  const { json, output } = runJson(["doctor"], "doctor", 2);
  expect(json.diagnostics.map(({ code }) => code)).toEqual([
    "MANAGER_AMBIGUOUS",
    "CFG_INVALID_JSON",
    "CLI_MODULE_UNVERIFIED",
  ]);
  expect(json.data).toMatchObject({
    project: { packageManager: null, nextVersion: "16.2.3" },
    configuration: { ok: false },
  });
  expect(output).not.toContain(projectRoot);
  expect(output).not.toContain("synthetic-private");
});

test("doctor does not treat project inspection as preset approval", async () => {
  await writeNextProject();
  await put(rootFile, {
    ...rootConfig,
    presets: [{ package: "synthetic-preset", version: "1.0.0" }],
  });
  const { json } = runJson(["doctor"], "doctor", 2);
  expect(json.diagnostics).toMatchObject([{ code: "CFG_PRESET_EVIDENCE" }]);
  expect(json.data.configuration).toEqual({ ok: false });
});

test.each(["validate", "doctor"])(
  "%s does not fetch a URL, execute project code, or write files",
  async (command) => {
    await writeNextProject();
    const schema = "https://fixtures.example.invalid/frontspan.schema.json";
    const contract = "https://fixtures.example.invalid/catalog.openapi.json";
    await put(rootFile, { ...rootConfig, $schema: schema });
    await put("frontspan/resources/catalog.json", {
      schemaVersion: 1,
      id: "catalog",
      kind: "http",
      contract: { kind: "url", url: { kind: "literal", value: contract } },
      upstream: { baseUrl: { kind: "env", name: "SYNTHETIC_CATALOG_URL" } },
    });
    await writeFile(
      join(projectRoot, "next.config.mjs"),
      `import { writeSync } from "node:fs";\nwriteSync(2, "${executionMarker}\\n");\nexport default {};\n`,
    );
    const entriesBefore = (
      await readdir(projectRoot, { recursive: true })
    ).sort();

    const { json, output } = runJson([command], command, 0);
    if (command === "validate") {
      expectProfile(json, null);
    } else {
      expect(json.diagnostics).toEqual([]);
      expect(json.data).toMatchObject({
        nodeVersion: expect.stringMatching(/^(24|26)\./u),
        project: {
          workspace: "standalone",
          packageManager: "npm",
          nextVersion: "16.2.3",
          appDirectory: "src/app",
          modules: { "@frontspan/core": { installedVersion: "0.0.0" } },
        },
        configuration: { ok: true, profile: null },
      });
    }
    expect(output).not.toContain("fixtures.example.invalid");
    expect(output).not.toContain("synthetic-private");
    expect((await readdir(projectRoot, { recursive: true })).sort()).toEqual(
      entriesBefore,
    );
  },
);
