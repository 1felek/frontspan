import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import console from "node:console";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

const core = fileURLToPath(new URL("../packages/core/", import.meta.url));
const cli = fileURLToPath(new URL("../packages/cli/", import.meta.url));
const temp = mkdtempSync(join(realpathSync(tmpdir()), "frontspan-consumer-"));
const cwd = join(temp, "core");
const cliMetadata = JSON.parse(readFileSync(join(cli, "package.json"), "utf8"));
const { packageManager } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);

function jsonFile(dir, file, value) {
  writeFileSync(join(dir, file), JSON.stringify(value));
}

function run(command, args, dir) {
  return execFileSync(command, args, {
    cwd: dir,
    encoding: "utf8",
    timeout: 60_000,
  });
}

function packWorkspace(dir, destination) {
  return JSON.parse(
    run(
      "pnpm",
      [
        "--config.ignore-scripts=true",
        "pack",
        "--json",
        "--pack-destination",
        destination,
      ],
      dir,
    ),
  );
}

function packCli(coreVersion) {
  // Use pnpm's real workspace-to-published manifest conversion, not a patched copy.
  const pack = packWorkspace(cli, temp);
  assert.equal(pack.manifest.dependencies["@frontspan/core"], coreVersion);
  assert.equal(
    pack.manifest.dependencies.commander,
    cliMetadata.dependencies.commander,
  );
  assert(pack.files.some((f) => f.path === "bin/frontspan.mjs"));
  return basename(pack.filename);
}

function checkCli(bin, args, dir, exitCode = 0) {
  const env = { ...process.env };
  delete env.FRONTSPAN_ENV;
  const result = spawnSync(bin, [...args, "--json"], {
    cwd: dir,
    env,
    encoding: "utf8",
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, exitCode, result.stderr + result.stdout);
  const data = JSON.parse(result.stdout);
  assert.equal(data.schemaVersion, 1);
  assert.equal(data.ok, exitCode === 0);
  return data;
}

function sha256(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function smokePresetEvidence(bin, project, manager, config) {
  const name = "synthetic-preset";
  const version = "1.0.0";
  const capsule = `.pnpm/${name}@${version}/node_modules/${name}`;
  const packageDirectory = `node_modules/${manager === "npm" ? name : capsule}`;
  const installed = join(project, packageDirectory);
  const lockfile = join(
    project,
    manager === "npm" ? "package-lock.json" : "pnpm-lock.yaml",
  );
  const file = "frontspan-preset.json";
  const presetBytes =
    '{"schemaVersion":1,"defaults":{"timeoutMs":1000},"policy":{"maxTimeoutMs":2000}}\n';
  const lockBytes =
    manager === "npm"
      ? '{"name":"synthetic-app","lockfileVersion":3}\n'
      : "lockfileVersion: '9.0'\n";

  // Approve independent fixture bytes, before creating the corresponding local
  // layout. This exercises local verification, not installer history.
  const evidence = `${manager}-approval.json`;
  jsonFile(temp, evidence, {
    schemaVersion: 1,
    packageManager: manager,
    lockfileDigest: sha256(lockBytes),
    presets: [
      {
        package: name,
        version,
        packageDirectory,
        expectedDigest: sha256(presetBytes),
      },
    ],
  });
  jsonFile(project, "package.json", {
    name: "synthetic-app",
    private: true,
    dependencies: { next: "16.0.0", [name]: version },
  });
  jsonFile(project, "frontspan.config.json", {
    ...config,
    presets: [{ package: name, version }],
  });
  writeFileSync(lockfile, lockBytes);
  mkdirSync(installed, { recursive: true });
  jsonFile(installed, "package.json", {
    name,
    version,
    exports: { [`./${file}`]: `./${file}` },
  });
  writeFileSync(join(installed, file), presetBytes);
  if (manager === "pnpm")
    symlinkSync(capsule, join(project, "node_modules", name), "dir");

  assert(
    checkCli(bin, ["validate"], project, 2).diagnostics.some(
      (d) => d.code === "CFG_PRESET_EVIDENCE",
    ),
  );
  const selection = ["--preset-evidence", join(temp, evidence)];
  assert.equal(
    checkCli(bin, ["validate", ...selection], project).data.profile,
    null,
  );
  assert.equal(
    checkCli(bin, ["doctor", ...selection], project).data.configuration.ok,
    true,
  );
  writeFileSync(lockfile, `${lockBytes}\n`);
  assert(
    checkCli(bin, ["validate", ...selection], project, 2).diagnostics.some(
      (d) => d.code === "CLI_PRESET_EVIDENCE_UNAVAILABLE",
    ),
  );
  writeFileSync(lockfile, lockBytes);
  writeFileSync(join(installed, file), `${presetBytes}\n`);
  assert(
    checkCli(bin, ["validate", ...selection], project, 2).diagnostics.some(
      (d) => d.code === "CFG_PRESET_INTEGRITY",
    ),
  );
}

function smokeWriter(dir) {
  // Use the pinned compiler, but resolve every import from the installed tarball.
  const compiler = fileURLToPath(
    new URL("../node_modules/typescript/bin/tsc", import.meta.url),
  );
  const common = [
    compiler,
    "--strict",
    "--target",
    "ES2024",
    "--skipLibCheck",
    "false",
  ];
  const fixture = "packed-writer-consumer.mts";
  copyFileSync(new URL(fixture, import.meta.url), join(dir, fixture));
  run(
    process.execPath,
    [
      ...common,
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      fixture,
    ],
    dir,
  );
  run(process.execPath, ["packed-writer-consumer.mjs"], dir);

  const browser = "browser-consumer.mts";
  writeFileSync(
    join(dir, browser),
    [
      'import * as core from "@frontspan/core";',
      "// @ts-expect-error -- The writer has no browser/default export condition.",
      'import * as writer from "@frontspan/core/config-writer";',
      "// @ts-expect-error -- Sync transactions have no browser/default export condition.",
      'import * as sync from "@frontspan/core/sync-transaction";',
      "void [core, writer, sync];",
    ].join("\n"),
  );
  run(
    process.execPath,
    [
      ...common,
      "--module",
      "ESNext",
      "--moduleResolution",
      "Bundler",
      "--noEmit",
      browser,
    ],
    dir,
  );
  console.log(
    `Packed writer runtime and declaration checks passed on Node ${process.version}`,
  );
}

function smokeCli(manager, tarballs) {
  const tool = join(temp, `${manager}-tool`);
  mkdirSync(tool);
  jsonFile(tool, "package.json", {
    name: "synthetic-cli-consumer",
    private: true,
    ...(manager === "pnpm" ? { packageManager } : {}),
    dependencies: tarballs,
  });
  if (manager === "pnpm") {
    // Local mappings are only for this disposable, unpublished consumer.
    writeFileSync(
      join(tool, "pnpm-workspace.yaml"),
      `overrides:\n  '@frontspan/core': ${JSON.stringify(tarballs["@frontspan/core"])}\n  commander: ${JSON.stringify(tarballs.commander)}\n`,
    );
    run(
      manager,
      ["install", "--offline", "--ignore-scripts", "--no-frozen-lockfile"],
      tool,
    );
  } else {
    run(
      manager,
      [
        "install",
        "--offline",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--engine-strict",
      ],
      tool,
    );
  }
  // Exercise the manager-installed bin. Use a separate synthetic app: file:
  // paths/overrides used to install the tool aren't valid app dependency pins.
  const bin = join(tool, "node_modules/.bin/frontspan");
  const project = join(temp, `${manager}-app`);
  mkdirSync(join(project, "app"), { recursive: true });
  mkdirSync(join(project, "node_modules/next"), { recursive: true });
  jsonFile(project, "package.json", {
    name: "synthetic-app",
    private: true,
    dependencies: { next: "16.0.0" },
  });
  jsonFile(join(project, "node_modules/next"), "package.json", {
    name: "next",
    version: "16.0.0",
  });
  // Doctor probes manager/layout markers; these markers do not attest an install.
  writeFileSync(
    join(project, manager === "npm" ? "package-lock.json" : "pnpm-lock.yaml"),
    manager === "npm" ? "{}\n" : "lockfileVersion: '9.0'\n",
  );
  const config = { schemaVersion: 1, project: { name: "synthetic-app" } };
  jsonFile(project, "frontspan.config.json", config);
  assert.equal(
    checkCli(bin, ["--version"], project).data.version,
    cliMetadata.version,
  );
  assert.equal(checkCli(bin, ["validate"], project).command, "validate");
  const doctor = checkCli(bin, ["doctor"], project);
  assert.equal(doctor.data.project.packageManager, manager);
  assert.equal(doctor.data.nodeVersion, process.versions.node);
  smokePresetEvidence(bin, project, manager, config);
  console.log(`Packed CLI smoke passed: ${manager}, Node ${process.version}`);
}

try {
  mkdirSync(cwd);
  // pnpm carries the workspace LICENSE into the real archive; direct npm
  // pack from packages/core does not. Consumers still install with npm/pnpm.
  const pack = packWorkspace(core, cwd);
  const coreArchive = basename(pack.filename);
  const files = pack.files.map(({ path }) => path);
  assert(files.includes("LICENSE"), "packed Core license is missing");
  assert(files.includes("dist/index.js"), "packed JS entry point is missing");
  assert(files.includes("dist/index.d.ts"), "packed declarations are missing");
  for (const file of [
    "dist/writer-api.js",
    "dist/writer-api.d.ts",
    "dist/sync-transaction-api.js",
    "dist/sync-transaction-api.d.ts",
  ]) {
    assert(files.includes(file), `missing packed writer file: ${file}`);
  }
  assert(!files.some((file) => file.startsWith("src/")), "source was packed");
  for (const kind of [
    "root",
    "resource",
    "endpoint",
    "environment",
    "preset",
  ]) {
    assert(
      files.includes(`dist/schemas/${kind}.schema.json`),
      "configuration schema was not packed",
    );
  }

  writeFileSync(
    join(cwd, "package.json"),
    JSON.stringify({ name: "synthetic-frontspan-consumer", private: true }),
  );
  execFileSync(
    "npm",
    [
      "install",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--engine-strict",
      join(cwd, coreArchive),
    ],
    { cwd, stdio: "inherit" },
  );
  assert.deepEqual(
    readFileSync(join(cwd, "node_modules/@frontspan/core/LICENSE")),
    readFileSync(new URL("../LICENSE", import.meta.url)),
    "installed Core license must match the repository LICENSE byte-for-byte",
  );
  writeFileSync(
    join(cwd, "frontspan.config.json"),
    JSON.stringify({
      schemaVersion: 1,
      project: { name: "synthetic-consumer" },
    }),
  );
  const consumer = `
    import assert from "node:assert/strict";
    import * as core from "@frontspan/core";
    import * as sync from "@frontspan/core/sync-transaction";
    import { createRequire } from "node:module";
    import { loadConfig, loadEffectiveConfig } from "@frontspan/core/config";
    import schema from "@frontspan/core/schemas/root.schema.json" with { type: "json" };
    assert.deepEqual(Object.keys(core), []);
    assert.deepEqual(Object.keys(sync), ["applySyncPlan", "applySyncRecovery", "prepareSyncApply", "previewSyncRecovery"]);
    assert.throws(() => createRequire(import.meta.url)("@frontspan/core/sync-transaction"), {code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});
    for (const file of ["config-writer.js", "config-transaction.mjs", "config-io.mjs", "sync-transaction-api.js", "sync-journal.mjs"]) {
      await assert.rejects(import("@frontspan/core/dist/" + file), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
    }
    assert.equal(schema.properties.schemaVersion.const, 1);
    const result = await loadConfig(".");
    assert.equal(result.ok, true);
    assert.equal(result.config.root.value.project.name, "synthetic-consumer");
    const effective = await loadEffectiveConfig(".", { evidence: [] });
    assert.equal(effective.ok, true);
    assert.equal(effective.config.profile, null);
  `;
  execFileSync(process.execPath, ["--input-type=module", "--eval", consumer], {
    cwd,
    stdio: "inherit",
  });
  console.log(`Packed ESM consumer smoke passed on Node ${process.version}`);
  smokeWriter(cwd);
  // Repack the exact Commander installed by the frozen workspace. This checks
  // its runtime contents in an offline consumer, not registry tarball provenance.
  const commander = realpathSync(join(cli, "node_modules/commander"));
  const [dep] = JSON.parse(
    run(
      "npm",
      [
        "pack",
        "--offline",
        "--ignore-scripts",
        "--json",
        "--pack-destination",
        temp,
      ],
      commander,
    ),
  );
  assert.equal(dep.name, "commander");
  assert.equal(dep.version, cliMetadata.dependencies.commander);
  const tarballs = {
    "@frontspan/cli": `file:../${packCli(pack.manifest.version)}`,
    "@frontspan/core": `file:../core/${coreArchive}`,
    commander: `file:../${dep.filename}`,
  };
  for (const manager of ["npm", "pnpm"]) smokeCli(manager, tarballs);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
