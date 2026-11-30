import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { env as parentEnv, execPath } from "node:process";
import { fileURLToPath, URL } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";

const bin = fileURLToPath(new URL("../bin/frontspan.mjs", import.meta.url));
const offlineGuard = fileURLToPath(
  new URL("./fixtures/offline-guard.mjs", import.meta.url),
);
const systemEnv = Object.fromEntries(
  Object.entries(parentEnv).filter(([key]) =>
    /^(systemroot|windir)$/i.test(key),
  ),
);
const evidenceOption = "--preset-evidence";
const unavailable = "CLI_PRESET_EVIDENCE_UNAVAILABLE";
const rootFile = "frontspan.config.json";
const presetFile = "frontspan-preset.json";
const rootConfig = { schemaVersion: 1, project: { name: "synthetic-store" } };
const npmPin = { package: "synthetic-private-preset", version: "1.2.3" };
const pnpmPin = { ...npmPin, package: "@synthetic-private/preset" };
const otherPin = { ...npmPin, package: "synthetic-private-other-preset" };
const presetBytes = '{"schemaVersion":1,"defaults":{},"policy":{}}\n';
// Neither fixture is a valid lockfile: the adapter only binds its exact bytes.
const lockBytes = "synthetic-private-opaque-lock\r\n";
const digest = (bytes) =>
  "sha256:" + createHash("sha256").update(bytes).digest("hex");
let temp;
let project;
let evidenceDir;
let evidenceFile;

beforeEach(async () => {
  temp = await mkdtemp(
    join(await realpath(tmpdir()), "frontspan-cli-evidence-"),
  );
  project = join(temp, "project");
  evidenceDir = join(temp, "evidence");
  evidenceFile = join(evidenceDir, "synthetic-private-evidence.json");
  await mkdir(evidenceDir);
});

afterEach(async () => {
  await rm(temp, { recursive: true, force: true });
});

async function put(path, content) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

const putJson = (path, value) => put(path, JSON.stringify(value));
const config = (pins) =>
  putJson(join(project, rootFile), { ...rootConfig, presets: pins });

async function fixture(
  manager = "npm",
  pins = [manager === "npm" ? npmPin : pnpmPin],
) {
  const section = manager === "npm" ? "dependencies" : "devDependencies";
  const manifest = {
    name: "synthetic-app",
    ...(manager === "pnpm" && { packageManager: "pnpm@11.29.0" }),
    dependencies: { next: "16.2.3", "@frontspan/core": "0.0.0" },
  };
  manifest[section] = {
    ...manifest[section],
    ...Object.fromEntries(
      pins.map(({ package: name, version }) => [name, version]),
    ),
  };
  const lock = join(
    project,
    manager === "npm" ? "package-lock.json" : "pnpm-lock.yaml",
  );
  await config(pins);
  await putJson(join(project, "package.json"), manifest);
  await put(lock, lockBytes);
  await mkdir(join(project, "src/app"), { recursive: true });
  for (const [name, version] of [
    ["next", "16.2.3"],
    ["@frontspan/core", "0.0.0"],
  ]) {
    await putJson(join(project, "node_modules", name, "package.json"), {
      name,
      version,
    });
  }

  const presets = [];
  for (const pin of pins) {
    const top = `node_modules/${pin.package}`;
    const capsule = `${pin.package.replace("/", "+")}@${pin.version}`;
    const virtual = `.pnpm/${capsule}/node_modules/${pin.package}`;
    const packageDirectory =
      manager === "npm" ? top : `node_modules/${virtual}`;
    await putJson(join(project, packageDirectory, "package.json"), {
      name: pin.package,
      version: pin.version,
      exports: { [`./${presetFile}`]: `./${presetFile}` },
    });
    await put(join(project, packageDirectory, presetFile), presetBytes);
    if (manager === "pnpm") {
      const link = join(project, top);
      await mkdir(dirname(link), { recursive: true });
      await symlink(
        `${pin.package.startsWith("@") ? "../" : ""}${virtual}`,
        link,
        "dir",
      );
    }
    presets.push({
      ...pin,
      packageDirectory,
      expectedDigest: digest(presetBytes),
    });
  }
  const bundle = {
    schemaVersion: 1,
    packageManager: manager,
    lockfileDigest: digest(lockBytes),
    presets,
  };
  await putJson(evidenceFile, bundle);
  return { bundle, lock, manifest };
}

function runJson(args, { command = "validate", status = 2 } = {}) {
  const result = spawnSync(
    execPath,
    [
      // The CLI may read fixtures but cannot write files or spawn subprocesses.
      "--permission",
      "--allow-fs-read=*",
      "--import",
      offlineGuard,
      bin,
      "--cwd",
      project,
      ...args,
    ],
    {
      cwd: temp,
      env: systemEnv,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 5_000,
      killSignal: "SIGKILL",
      maxBuffer: 1024 * 1024,
    },
  );
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  expect(result.signal).toBeNull();
  expect(result.status, output).toBe(status);
  expect(output).not.toContain("FRONTSPAN_TEST_NETWORK_ATTEMPT");
  expect(output).not.toContain(temp);
  expect(output).not.toMatch(/synthetic-private|sha256:[a-f0-9]{64}/iu);
  // Parsing the entire stream also rejects progress or a second JSON record.
  const json = JSON.parse(result.stdout);
  expect(json).toMatchObject({
    schemaVersion: 1,
    ok: status === 0,
    command,
    diagnostics: expect.any(Array),
  });
  return json;
}

function check(command = "validate", { file = evidenceFile, status = 2 } = {}) {
  return runJson([command, evidenceOption, file, "--json"], {
    command,
    status,
  });
}

function expectCode(json, code) {
  expect(json.diagnostics).toMatchObject([
    {
      code: code instanceof RegExp ? expect.stringMatching(code) : code,
      severity: "error",
    },
  ]);
}

test.each(["npm", "pnpm"])(
  "validate and doctor accept external %s evidence",
  async (manager) => {
    await fixture(manager);
    expectCode(runJson(["validate", "--json"]), "CFG_PRESET_EVIDENCE");
    expect(check("validate", { status: 0 })).toMatchObject({
      diagnostics: [],
      data: { profile: null },
    });
    expect(check("doctor", { status: 0 })).toMatchObject({
      diagnostics: [],
      data: {
        project: { packageManager: manager },
        configuration: { ok: true, profile: null },
      },
    });
  },
);

test.each(["validate", "doctor"])(
  "%s reports JSON usage errors for missing, empty, or repeated evidence options",
  async (command) => {
    await fixture();
    for (const args of [
      [evidenceOption],
      [evidenceOption, ""],
      [evidenceOption, evidenceFile, evidenceOption, evidenceFile],
    ]) {
      expectCode(
        runJson([command, ...args, "--json"], { command: "cli" }),
        "CLI_USAGE",
      );
    }
  },
);

test.each([
  { label: "help", args: ["help", "validate"] },
  { label: "--version", args: ["--version"] },
])("$label does not accept the evidence option", async ({ args }) => {
  await fixture();
  expectCode(
    runJson(["--json", ...args, evidenceOption, evidenceFile], {
      command: "cli",
    }),
    "CLI_USAGE",
  );
});

test("rejects a stale lock digest without falling back, even when no presets are requested", async () => {
  const { lock } = await fixture();
  await writeFile(lock, lockBytes + "\n");
  expectCode(check(), unavailable);

  await config([]);
  const json = check("doctor");
  expectCode(json, unavailable);
  expect(json.data.configuration).toEqual({ ok: false });
});

test.each([
  [
    "a duplicate top-level key",
    (bundle) => `{"schemaVersion":1,${JSON.stringify(bundle).slice(1)}`,
  ],
  [
    "an escaped duplicate record key",
    (bundle) =>
      JSON.stringify(bundle).replace(
        '"package":',
        String.raw`"\u0070ackage":"${npmPin.package}","package":`,
      ),
  ],
  [
    "an extra top-level key",
    (bundle) => JSON.stringify({ ...bundle, extra: "synthetic-private-extra" }),
  ],
  [
    "an extra record key",
    (bundle) =>
      JSON.stringify({
        ...bundle,
        presets: bundle.presets.map((record) => ({ ...record, extra: true })),
      }),
  ],
  [
    "an unsupported schema version",
    (bundle) => JSON.stringify({ ...bundle, schemaVersion: 2 }),
  ],
  [
    "an uppercase digest",
    (bundle) =>
      JSON.stringify({
        ...bundle,
        presets: bundle.presets.map((record) => ({
          ...record,
          expectedDigest: `sha256:${record.expectedDigest.slice(7).toUpperCase()}`,
        })),
      }),
  ],
])("rejects evidence JSON with %s", async (_label, encode) => {
  const { bundle } = await fixture();
  await writeFile(evidenceFile, encode(bundle));
  expectCode(check(), unavailable);
});

test.each([
  "inside the project",
  "inside its enclosing Git checkout",
  "a symlink",
  "a directory",
])("rejects an evidence path that is %s", async (placement) => {
  const { bundle } = await fixture();
  let file = evidenceFile;
  if (placement === "inside the project") {
    file = join(project, "synthetic-private-evidence.json");
    await putJson(file, bundle);
  } else if (placement === "inside its enclosing Git checkout") {
    await mkdir(join(temp, ".git"));
  } else if (placement === "a symlink") {
    file = join(evidenceDir, "synthetic-private-link.json");
    await symlink(evidenceFile, file, "file");
  } else {
    file = evidenceDir;
  }
  expectCode(check("validate", { file }), unavailable);
});

test.each([
  "missing",
  "competing with pnpm",
  "competing with npm shrinkwrap",
  "symlinked",
  "a directory",
])("rejects an npm lockfile that is %s", async (state) => {
  const { lock } = await fixture();
  if (
    state === "competing with pnpm" ||
    state === "competing with npm shrinkwrap"
  ) {
    await put(
      join(
        project,
        state === "competing with pnpm"
          ? "pnpm-lock.yaml"
          : "npm-shrinkwrap.json",
      ),
      lockBytes,
    );
  } else {
    await rm(lock);
    if (state === "symlinked") {
      const target = join(evidenceDir, "synthetic-private-lock.json");
      await put(target, lockBytes);
      await symlink(target, lock, "file");
    } else if (state === "a directory") {
      await mkdir(lock);
    }
  }
  expectCode(check(), unavailable);
});

test.each([
  [
    "a range instead of an exact dependency",
    ({ dependencies }) => ({
      dependencies: { ...dependencies, [npmPin.package]: `^${npmPin.version}` },
    }),
  ],
  [
    "only an optional dependency",
    ({ dependencies }) => {
      const { [npmPin.package]: version, ...rest } = dependencies;
      return {
        dependencies: rest,
        optionalDependencies: { [npmPin.package]: version },
      };
    },
  ],
  [
    "an override of the exact dependency",
    () => ({ overrides: { [npmPin.package]: npmPin.version } }),
  ],
  ["a conflicting manager pin", () => ({ packageManager: "pnpm@11.29.0" })],
  ["workspaces", () => ({ workspaces: ["packages/*"] })],
])("rejects a root manifest with %s", async (_label, patch) => {
  const { manifest } = await fixture();
  await putJson(join(project, "package.json"), {
    ...manifest,
    ...patch(manifest),
  });
  expectCode(check(), unavailable);
});

test.each(["outside the project", "in the wrong capsule"])(
  "rejects a pnpm link to a byte-identical package %s",
  async (placement) => {
    const { bundle } = await fixture("pnpm");
    const installed = join(project, bundle.presets[0].packageDirectory);
    const wrong =
      placement === "outside the project"
        ? join(evidenceDir, "synthetic-private-escaped-package")
        : join(
            project,
            "node_modules/.pnpm/@synthetic-private+preset@9.9.9/node_modules",
            pnpmPin.package,
          );
    await cp(installed, wrong, { recursive: true });
    const top = join(project, "node_modules", pnpmPin.package);
    await rm(top);
    await symlink(relative(dirname(top), wrong), top, "dir");

    expectCode(
      check(),
      /^(CLI_PRESET_EVIDENCE_UNAVAILABLE|CFG_PRESET_INVALID)$/u,
    );
  },
);

test("rejects a pnpm virtual-store parent link even with the approved bytes", async () => {
  await fixture("pnpm");
  const store = join(project, "node_modules/.pnpm");
  const external = join(evidenceDir, "store");
  await cp(store, external, { recursive: true });
  await rm(store, { recursive: true });
  await symlink(external, store, "dir");
  expectCode(check(), unavailable);
});

test.each([".modules.yaml", ".pnpm"])(
  "rejects an npm install with competing pnpm marker %s",
  async (marker) => {
    await fixture();
    await put(join(project, "node_modules", marker), "synthetic marker");
    expectCode(check(), unavailable);
  },
);

test("reports integrity failure when only the installed preset bytes change", async () => {
  const { bundle } = await fixture();
  await put(
    join(project, bundle.presets[0].packageDirectory, presetFile),
    presetBytes + "\n",
  );
  expectCode(check(), "CFG_PRESET_INTEGRITY");
});

test("rejects an invalid preset manifest after verifying the install layout", async () => {
  const { bundle } = await fixture();
  await putJson(
    join(project, bundle.presets[0].packageDirectory, "package.json"),
    {
      name: npmPin.package,
      version: npmPin.version,
      exports: { [`./${presetFile}`]: "./synthetic-private-wrong-export.json" },
    },
  );
  expectCode(check(), "CFG_PRESET_INVALID");
});

test("requires a complete match between approved and authored pins", async () => {
  const { bundle } = await fixture("npm", [npmPin, otherPin]);
  expect(check("validate", { status: 0 }).diagnostics).toEqual([]);

  await putJson(evidenceFile, { ...bundle, presets: [bundle.presets[0]] });
  expectCode(check(), "CFG_PRESET_EVIDENCE");

  await putJson(evidenceFile, bundle);
  await config([npmPin]);
  expectCode(check(), "CFG_PRESET_EVIDENCE");

  await config([{ ...npmPin, version: "2.0.0" }, otherPin]);
  expectCode(check(), "CFG_PRESET_EVIDENCE");
});
