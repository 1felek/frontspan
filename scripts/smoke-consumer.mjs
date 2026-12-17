import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import console from "node:console";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

const core = fileURLToPath(new URL("../packages/core/", import.meta.url));
const cli = fileURLToPath(new URL("../packages/cli/", import.meta.url));
const temp = mkdtempSync(join(realpathSync(tmpdir()), "frontspan-consumer-"));
const keep = process.env.FRONTSPAN_PACK_EVIDENCE_DIR;
const license = readFileSync(new URL("../LICENSE", import.meta.url), "utf8");
const schemas = ["root", "resource", "endpoint", "environment", "preset"];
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
    env: { ...process.env, npm_config_cache: join(temp, "npm-cache") },
  });
}

function packNpm(dir) {
  const [pack] = JSON.parse(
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
      dir,
    ),
  );
  return basename(pack.filename);
}

function checkPnpmVersion(dir) {
  const version = run("pnpm", ["--version"], dir).trim();
  assert.equal(`pnpm@${version}`, packageManager);
  return version;
}

function packCli() {
  // pnpm rewrites the Core workspace dependency in the real packed manifest.
  checkPnpmVersion(cli);
  const pack = JSON.parse(
    run(
      "pnpm",
      [
        "--config.ignore-scripts=true",
        "pack",
        "--json",
        "--pack-destination",
        temp,
      ],
      cli,
    ),
  );
  return basename(pack.filename);
}

function inspectArchive(filename, licenseText, expectedFiles) {
  const files = run("tar", ["-tf", filename], temp)
    .trimEnd()
    .split("\n")
    .sort();
  assert(files.includes("package/LICENSE"), `${filename}: missing LICENSE`);
  const read = (file) =>
    run("tar", ["-xOf", filename, `package/${file}`], temp);
  assert.equal(
    read("LICENSE"),
    licenseText,
    `${filename}: LICENSE bytes differ`,
  );
  if (expectedFiles) {
    assert.deepEqual(
      files,
      ["LICENSE", "README.md", "package.json", ...expectedFiles]
        .map((file) => `package/${file}`)
        .sort(),
      `${filename}: unexpected payload`,
    );
  }
  const manifest = JSON.parse(read("package.json"));
  for (const field of [
    "optionalDependencies",
    "peerDependencies",
    "bundleDependencies",
    "bundledDependencies",
  ]) {
    assert.deepEqual(
      manifest[field],
      undefined,
      `${filename}: unexpected ${field}`,
    );
  }
  return {
    filename,
    sha256: sha256(readFileSync(join(temp, filename))),
    manifest,
    files,
  };
}

function compiledFiles(dir, declarations) {
  const src = join(dir, "src");
  return readdirSync(src, { recursive: true, withFileTypes: true }).flatMap(
    (entry) => {
      if (!entry.isFile() || !/\.(ts|mjs)$/.test(entry.name)) return [];
      const file = `dist/${relative(src, join(entry.parentPath, entry.name))}`;
      return [
        file.replace(/\.ts$/, ".js"),
        ...(declarations
          ? [file.replace(/\.ts$/, ".d.ts").replace(/\.mjs$/, ".d.mts")]
          : []),
      ];
    },
  );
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

function checkInstalled(manager, tool, archives) {
  const [cliPack, corePack, commanderPack] = archives;
  for (const { manifest } of archives) {
    const installed = join(tool, "node_modules", manifest.name, "package.json");
    assert.deepEqual(JSON.parse(readFileSync(installed, "utf8")), manifest);
    if (manifest.name !== "commander") {
      assert.equal(
        readFileSync(join(installed, "../LICENSE"), "utf8"),
        license,
      );
    }
  }
  // Verify the two runtime edges lead to the same local copies we just checked.
  const cliDir = realpathSync(join(tool, "node_modules/@frontspan/cli"));
  for (const { manifest } of [corePack, commanderPack]) {
    assert.equal(
      realpathSync(join(cliDir, "../..", manifest.name)),
      realpathSync(join(tool, "node_modules", manifest.name)),
    );
  }
  const tree = JSON.parse(
    run(
      manager,
      manager === "npm"
        ? ["ls", "--all", "--json", "--offline"]
        : ["list", "--depth=99", "--json"],
      tool,
    ),
  );
  const { dependencies } = manager === "npm" ? tree : tree[0];
  const all = [cliPack, corePack, commanderPack].map(
    ({ manifest }) => manifest.name,
  );
  assert.deepEqual(Object.keys(dependencies).sort(), all.sort());
  const edges = dependencies[cliPack.manifest.name].dependencies;
  const leaves = [corePack.manifest.name, commanderPack.manifest.name];
  assert.deepEqual(Object.keys(edges).sort(), leaves);
  for (const name of leaves) {
    assert.deepEqual(Object.keys(dependencies[name].dependencies ?? {}), []);
    assert.deepEqual(Object.keys(edges[name].dependencies ?? {}), []);
  }
  return tree;
}

function smokeCli(manager, tarballs, archives) {
  const tool = join(temp, `${manager}-tool`);
  mkdirSync(tool);
  jsonFile(tool, "package.json", {
    name: "synthetic-cli-consumer",
    private: true,
    ...(manager === "pnpm" ? { packageManager } : {}),
    dependencies: tarballs,
  });
  if (manager === "pnpm") {
    checkPnpmVersion(tool);
    // Local mappings are only for this disposable, unpublished consumer.
    writeFileSync(
      join(tool, "pnpm-workspace.yaml"),
      `overrides:\n  '@frontspan/core': ${JSON.stringify(tarballs["@frontspan/core"])}\n  commander: ${JSON.stringify(tarballs.commander)}\n`,
    );
    run(
      manager,
      [
        "--config.engine-strict=true",
        "install",
        "--offline",
        "--ignore-scripts",
        "--no-frozen-lockfile",
        "--store-dir",
        join(temp, "pnpm-store"),
      ],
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
  const tree = checkInstalled(manager, tool, archives);
  smokeCore(tool);
  smokeWriter(tool);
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
  assert.equal(checkCli(bin, ["--help"], project).command, "help");
  assert.equal(checkCli(bin, ["validate"], project).command, "validate");
  const doctor = checkCli(bin, ["doctor"], project);
  assert.equal(doctor.data.project.packageManager, manager);
  assert.equal(doctor.data.nodeVersion, process.versions.node);
  smokePresetEvidence(bin, project, manager, config);
  console.log(`Packed CLI smoke passed: ${manager}, Node ${process.version}`);
  return tree;
}

function smokeCore(cwd) {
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
    import { parseStrictJson } from "@frontspan/core/strict-json";
    assert.equal(parseStrictJson('{"ok":true}').ok, true);
    await assert.rejects(import("@frontspan/cli"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
    for (const kind of ${JSON.stringify(schemas)}) {
      const { default: schema } = await import("@frontspan/core/schemas/" + kind + ".schema.json", { with: { type: "json" } });
      assert.equal(schema.properties.schemaVersion.const, 1);
    }
    assert.deepEqual(Object.keys(core), []);
    assert.deepEqual(Object.keys(sync), ["applySyncPlan", "applySyncRecovery", "prepareSyncApply", "previewSyncRecovery"]);
    assert.throws(() => createRequire(import.meta.url)("@frontspan/core/sync-transaction"), {code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});
    for (const file of ["config-writer.js", "config-transaction.mjs", "config-io.mjs", "sync-transaction-api.js", "sync-journal.mjs"]) {
      await assert.rejects(import("@frontspan/core/dist/" + file), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
    }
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
}

try {
  // Direct npm pack must include LICENSE with lifecycle scripts disabled.
  const corePack = inspectArchive(packNpm(core), license, [
    ...compiledFiles(core, true),
    ...schemas.map((kind) => `dist/schemas/${kind}.schema.json`),
  ]);
  for (const kind of schemas) {
    const file = `schemas/${kind}.schema.json`;
    assert.deepEqual(
      JSON.parse(
        run("tar", ["-xOf", corePack.filename, `package/dist/${file}`], temp),
      ),
      JSON.parse(readFileSync(join(core, "src", file), "utf8")),
      `packed schema differs: ${file}`,
    );
  }
  const cliPack = inspectArchive(packCli(), license, [
    "bin/frontspan.mjs",
    ...compiledFiles(cli, false),
  ]);
  // Local re-pack of the exact frozen runtime dependency, not registry provenance.
  const commander = realpathSync(join(cli, "node_modules/commander"));
  const commanderPack = inspectArchive(
    packNpm(commander),
    readFileSync(join(commander, "LICENSE"), "utf8"),
  );
  for (const [pack, name] of [
    [corePack, "@frontspan/core"],
    [cliPack, "@frontspan/cli"],
    [commanderPack, "commander"],
  ]) {
    assert.equal(pack.manifest.name, name);
    assert.equal(
      pack.manifest.license,
      name === "commander" ? "MIT" : "Apache-2.0",
    );
    if (name !== "commander") assert.equal(pack.manifest.private, true);
    console.log(`${pack.filename} ${pack.sha256} (${pack.files.length} files)`);
  }
  assert.equal(corePack.manifest.dependencies, undefined);
  assert.equal(commanderPack.manifest.dependencies, undefined);
  assert.equal(
    commanderPack.manifest.version,
    cliMetadata.dependencies.commander,
  );
  assert.deepEqual(cliPack.manifest.dependencies, {
    "@frontspan/core": corePack.manifest.version,
    commander: commanderPack.manifest.version,
  });
  assert.deepEqual(cliPack.manifest.bin, { frontspan: "./bin/frontspan.mjs" });
  assert.deepEqual(cliPack.manifest.exports, {});

  const archives = [cliPack, corePack, commanderPack];
  const tarballs = Object.fromEntries(
    archives.map(({ filename, manifest }) => [
      manifest.name,
      `file:../${filename}`,
    ]),
  );
  const trees = {};
  for (const manager of ["npm", "pnpm"])
    trees[manager] = smokeCli(manager, tarballs, archives);
  if (keep) {
    mkdirSync(keep);
    for (const { filename } of archives)
      copyFileSync(join(temp, filename), join(keep, filename));
    jsonFile(keep, "evidence.json", {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      npm: run("npm", ["--version"], temp).trim(),
      pnpm: checkPnpmVersion(join(temp, "pnpm-tool")),
      archives,
      trees,
    });
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
