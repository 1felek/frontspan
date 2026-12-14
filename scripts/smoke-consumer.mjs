import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import console from "node:console";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import {
  cliEnv,
  smokeStudio,
  smokeStudioRefusal,
} from "./smoke-studio-consumer.mjs";
import { smokeStudioParity } from "./smoke-studio-parity.mjs";

const core = fileURLToPath(new URL("../packages/core/", import.meta.url));
const cli = fileURLToPath(new URL("../packages/cli/", import.meta.url));
const codegen = fileURLToPath(new URL("../packages/codegen/", import.meta.url));
const studio = fileURLToPath(new URL("../packages/studio/", import.meta.url));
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

function packWorkspace(dir) {
  // Exercise pnpm's workspace-to-published manifest conversion, not a patched copy.
  return JSON.parse(
    run(
      "pnpm",
      [
        "--config.ignore-scripts=true",
        "pack",
        "--json",
        "--pack-destination",
        temp,
      ],
      dir,
    ),
  );
}

function packLocal(dir, destination = temp) {
  const [pack] = JSON.parse(
    run(
      "npm",
      [
        "pack",
        "--offline",
        "--ignore-scripts",
        "--json",
        "--pack-destination",
        destination,
        "--cache",
        join(temp, "npm-cache"),
      ],
      dir,
    ),
  );
  return pack;
}

function packStudioFixture(kind, source, version = cliMetadata.version) {
  const dir = join(temp, kind);
  mkdirSync(dir);
  jsonFile(dir, "package.json", {
    name: "@frontspan/studio",
    version,
    type: "module",
    exports: { "./server": { node: { import: "./server.js" } } },
  });
  writeFileSync(join(dir, "server.js"), source);
  const pack = packLocal(dir, dir);
  assert.equal(pack.name, "@frontspan/studio");
  assert.equal(pack.version, version);
  return `file:../${kind}/${pack.filename}`;
}

function checkCli(bin, args, dir, exitCode = 0) {
  const env = cliEnv();
  const preload = pathToFileURL(join(temp, "ordinary-cli-guard.mjs"));
  env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --import=${preload}`;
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

function installConsumer(
  manager,
  scenario,
  tarballs,
  { incompatiblePeer = false } = {},
) {
  const tool = join(temp, `${manager}-${scenario}`);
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
      `overrides:\n${[
        "@frontspan/core",
        "@frontspan/codegen",
        "commander",
        "typescript",
      ]
        .map((name) => `  '${name}': ${JSON.stringify(tarballs[name])}\n`)
        .join("")}`,
    );
  }
  const args =
    manager === "pnpm"
      ? ["--no-frozen-lockfile", "--store-dir", join(temp, "pnpm-store")]
      : [
          "--no-audit",
          "--no-fund",
          "--engine-strict",
          "--cache",
          join(temp, "npm-cache"),
        ];
  const result = spawnSync(
    manager,
    ["install", "--offline", "--ignore-scripts", ...args],
    {
      cwd: tool,
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  if (result.error) throw result.error;
  assert.equal(
    result.signal,
    null,
    `${manager} ${scenario}: installer terminated by a signal`,
  );
  if (result.status === 0) return tool;

  // Some managers reject the conflict directly; others try to resolve the exact
  // peer from the registry and must fail closed in this clean offline consumer.
  // An unrelated install failure is not evidence about the incompatible peer.
  const output = `${result.stdout}\n${result.stderr}`;
  const peerFailure =
    /\b(?:ERESOLVE|ENOTCACHED|ERR_PNPM_PEER_DEP_ISSUES|ERR_PNPM_NO_OFFLINE_META|ERR_PNPM_NO_OFFLINE_TARBALL)\b/u.exec(
      output,
    );
  if (
    incompatiblePeer &&
    peerFailure &&
    /@frontspan(?:\/|%2f)studio\b/iu.test(output)
  ) {
    console.log(
      `Packed Studio ${scenario}: ${manager} Node ${process.version}, install refused (exit ${result.status}, ${peerFailure[0]}); launch not attempted`,
    );
    return undefined;
  }
  assert.equal(
    result.status,
    0,
    `${manager} ${scenario}: install failed\n${output}`,
  );
}

function smokeOrdinaryCli(manager, tool) {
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

function assertPackedFiles(pack, expected) {
  const files = pack.files.map(({ path }) => path);
  for (const file of expected)
    assert(
      files.includes(file),
      `${pack.manifest.name}: missing packed ${file}`,
    );
  assert(
    !files.some((file) => /^(?:src|test|node_modules)\//u.test(file)),
    `${pack.manifest.name}: workspace files were packed`,
  );
}

function assertStudioInventory(pack) {
  const archive = join(temp, basename(pack.filename));
  const prefix = "package/";
  const manifest = "dist/static/manifest.json";
  const assets = JSON.parse(
    run("tar", ["-xOzf", archive, prefix + manifest], temp),
  );
  assert(
    Array.isArray(assets),
    "packed Studio asset manifest must be an array",
  );
  for (const asset of assets) {
    assert(
      typeof asset === "string" &&
        /^assets\/[A-Za-z0-9_-]+-[A-Za-z0-9_-]{8,64}\.(?:js|css|svg|png|woff2)(?![\s\S])/u.test(
          asset,
        ),
      "packed Studio manifest contains a path outside the hashed asset allowlist",
    );
  }
  assert.equal(
    new Set(assets).size,
    assets.length,
    "duplicate Studio asset manifest entry",
  );
  const expected = [
    "package.json",
    "LICENSE",
    "README.md",
    "dist/server.js",
    "dist/server.d.ts",
    "dist/rpc.js",
    "dist/rpc.d.ts",
    ...["http", "packaged-assets", "wire"].flatMap((name) => [
      `dist/${name}.mjs`,
      `dist/${name}.d.mts`,
    ]),
    "dist/static/index.html",
    manifest,
    ...assets.map((asset) => `dist/static/${asset}`),
  ]
    .map((file) => prefix + file)
    .sort();
  const listing = run("tar", ["-tzf", archive], temp);
  assert(listing.endsWith("\n"), "invalid Studio tar listing");
  const names = listing.slice(0, -1).split("\n");
  assert.deepEqual(
    names.sort(),
    expected,
    "unexpected Studio tarball inventory",
  );
  // A symlink, hardlink or other special member with an allowed name is not an allowed file.
  const entries = run("tar", ["-tvzf", archive], temp).trimEnd().split("\n");
  assert(
    entries.length === expected.length &&
      entries.every((entry) => entry.startsWith("-")),
    "Studio archive must contain only regular files",
  );
}

function smokeStudioExports(dir, version) {
  const runtime = `
    import assert from "node:assert/strict";
    import { createRequire } from "node:module";
    import * as studio from "@frontspan/studio/server";
    import * as read from "@frontspan/codegen/sync-read";
    assert.deepEqual(Object.keys(studio), ["startStudio", "studioVersion"]);
    assert.equal(typeof studio.startStudio, "function");
    assert.equal(studio.studioVersion, ${JSON.stringify(version)});
    assert.deepEqual(Object.keys(read), ["checkOfflineSync", "previewOfflineSync"]);
    for (const entry of ["@frontspan/studio/server", "@frontspan/codegen/sync-read"])
      assert.throws(() => createRequire(import.meta.url)(entry), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
    for (const entry of ["@frontspan/studio", "@frontspan/codegen", "@frontspan/studio/dist/server.js", "@frontspan/codegen/dist/sync-read.js"])
      await assert.rejects(import(entry), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
    const readRequire = createRequire(import.meta.resolve("@frontspan/codegen/sync-read"));
    assert.equal(readRequire("typescript").version, "6.0.3");
  `;
  run(process.execPath, ["--input-type=module", "--eval", runtime], dir);

  const compiler = join(dir, "node_modules/typescript/bin/tsc");
  const nodeFixture = "studio-node-consumer.mts";
  const browserFixture = "studio-browser-consumer.mts";
  writeFileSync(
    join(dir, nodeFixture),
    `
    import { startStudio, type StudioReadService } from "@frontspan/studio/server";
    import { checkOfflineSync, previewOfflineSync, type PreviewOfflineSyncInput } from "@frontspan/codegen/sync-read";
    import { inspectRevision } from "@frontspan/core/config";
    declare const service: StudioReadService;
    declare const options: PreviewOfflineSyncInput;
    const start: (options: { service: StudioReadService; signal: AbortSignal; launch: () => void }) => Promise<{ close(): Promise<void> }> = startStudio;
    void [start, checkOfflineSync(options), previewOfflineSync(options), service, inspectRevision];
  `,
  );
  writeFileSync(
    join(dir, browserFixture),
    `
    // @ts-expect-error -- Studio has no browser/default export condition.
    import { startStudio } from "@frontspan/studio/server";
    // @ts-expect-error -- Codegen Sync reads have no browser/default export condition.
    import { checkOfflineSync } from "@frontspan/codegen/sync-read";
    void [startStudio, checkOfflineSync];
  `,
  );
  const common = [compiler, "--strict", "--target", "ES2024", "--noEmit"];
  run(
    process.execPath,
    [
      ...common,
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      nodeFixture,
    ],
    dir,
  );
  run(
    process.execPath,
    [
      ...common,
      "--module",
      "ESNext",
      "--moduleResolution",
      "Bundler",
      browserFixture,
    ],
    dir,
  );
}

try {
  mkdirSync(cwd);
  const pack = packLocal(core, cwd);
  const files = pack.files.map(({ path }) => path);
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
      "--cache",
      join(temp, "npm-cache"),
      join(cwd, pack.filename),
    ],
    { cwd, stdio: "inherit" },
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
  const cliPack = packWorkspace(cli);
  const codegenPack = packWorkspace(codegen);
  const studioPack = packWorkspace(studio);
  // Repack the exact frozen workspace copies, not fresh registry tarballs.
  const commander = packLocal(
    realpathSync(join(cli, "node_modules/commander")),
  );
  // pnpm can hard-link identical files in its store. npm pack would encode
  // those as tar hard links, which npm install drops. Pack independent copies.
  const compilerSource = join(temp, "typescript-source");
  cpSync(
    realpathSync(join(codegen, "node_modules/typescript")),
    compilerSource,
    {
      recursive: true,
    },
  );
  const typescript = packLocal(compilerSource);
  assert.equal(commander.name, "commander");
  assert.equal(typescript.name, "typescript");
  assert.deepEqual(cliPack.manifest.dependencies, {
    "@frontspan/core": pack.version,
    "@frontspan/codegen": codegenPack.manifest.version,
    commander: commander.version,
  });
  assert.deepEqual(cliPack.manifest.peerDependencies, {
    "@frontspan/studio": studioPack.manifest.version,
  });
  assert.equal(
    cliPack.manifest.peerDependenciesMeta["@frontspan/studio"].optional,
    true,
  );
  assert.equal(cliPack.manifest.version, studioPack.manifest.version);
  assert.deepEqual(codegenPack.manifest.dependencies, {
    "@frontspan/core": pack.version,
    typescript: typescript.version,
  });
  assert.deepEqual(studioPack.manifest.dependencies ?? {}, {});
  assert.equal(typescript.version, "6.0.3");
  assertPackedFiles(cliPack, ["bin/frontspan.mjs"]);
  assertPackedFiles(codegenPack, ["dist/sync-read.js", "dist/sync-read.d.ts"]);
  assertStudioInventory(studioPack);
  console.log(
    `Additional CLI runtime tarballs (compressed bytes): Codegen ${statSync(join(temp, basename(codegenPack.filename))).size}, TypeScript ${typescript.size}`,
  );

  const tarballs = {
    "@frontspan/cli": `file:../${basename(cliPack.filename)}`,
    "@frontspan/core": `file:../core/${basename(pack.filename)}`,
    "@frontspan/codegen": `file:../${basename(codegenPack.filename)}`,
    commander: `file:../${commander.filename}`,
    typescript: `file:../${typescript.filename}`,
  };
  const wrongVersion = "999.0.0";
  assert.notEqual(
    wrongVersion,
    cliPack.manifest.peerDependencies["@frontspan/studio"],
  );
  const wrongServer = `export const studioVersion = ${JSON.stringify(wrongVersion)}; export function startStudio() { throw new Error("synthetic-studio-load-failure"); }`;
  const variants = {
    matching: `file:../${basename(studioPack.filename)}`,
    // Keep runtime-only incompatibility distinct from installer peer resolution.
    version: packStudioFixture("wrong-runtime-version", wrongServer),
    broken: packStudioFixture(
      "broken-entry",
      'import "./synthetic-studio-load-failure.js";',
    ),
  };
  const incompatible = packStudioFixture(
    "wrong-peer-version",
    wrongServer,
    wrongVersion,
  );
  writeFileSync(
    join(temp, "ordinary-cli-guard.mjs"),
    `
    import { registerHooks } from "node:module";
    import process from "node:process";
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === "@frontspan/studio/server" || specifier === "@frontspan/codegen/sync-read") {
        process.stderr.write("Ordinary CLI attempted to resolve " + specifier + "\\n");
        process.exit(86);
      }
      return next(specifier, context);
    } });
  `,
  );
  for (const manager of ["npm", "pnpm"]) {
    const absent = installConsumer(manager, "absent", tarballs);
    assert(
      !existsSync(join(absent, "node_modules/@frontspan/studio")),
      "optional Studio peer was installed",
    );
    smokeOrdinaryCli(manager, absent);
    const cliBin = (tool) => join(tool, "node_modules/.bin/frontspan");
    smokeStudioRefusal(cliBin(absent), absent, absent, "STUDIO_MISSING");
    console.log(
      `Packed Studio absent: ${manager} Node ${process.version}, launch refused`,
    );
    for (const [scenario, variant] of Object.entries(variants)) {
      const tool = installConsumer(manager, scenario, {
        ...tarballs,
        "@frontspan/studio": variant,
      });
      if (scenario === "matching") {
        smokeStudioExports(tool, studioPack.manifest.version);
        await smokeStudio(
          cliBin(tool),
          tool,
          join(temp, `${manager}-studio-project`),
        );
        if (typeof process.geteuid === "function") {
          await smokeStudioParity({
            consumer: tool,
            project: join(temp, `${manager}-studio-parity-project`),
            adapter: join(cli, "dist/studio-service.js"),
          });
          console.log(
            `Packed synthetic Sync parity passed: ${manager} Node ${process.version}; not a standalone CLI Sync test`,
          );
        } else {
          console.log(
            "Skipped packed positive Sync parity: POSIX observation is unavailable",
          );
        }
      } else {
        smokeStudioRefusal(
          cliBin(tool),
          tool,
          tool,
          scenario === "version" ? "STUDIO_VERSION" : "STUDIO_BROKEN",
        );
      }
      console.log(
        `Packed Studio ${scenario}: ${manager} Node ${process.version}, ${scenario === "matching" ? "project read and missing Sync evidence verified" : "launch refused"}`,
      );
    }
    const tool = installConsumer(
      manager,
      "incompatible-peer",
      {
        ...tarballs,
        "@frontspan/studio": incompatible,
      },
      { incompatiblePeer: true },
    );
    if (tool) {
      const installed = JSON.parse(
        readFileSync(
          join(tool, "node_modules/@frontspan/studio/package.json"),
          "utf8",
        ),
      );
      assert.equal(
        installed.version,
        wrongVersion,
        "installer did not install the incompatible fixture",
      );
      // A permissive installer may install but not link an incompatible peer.
      const code = smokeStudioRefusal(cliBin(tool), tool, tool, [
        "STUDIO_VERSION",
        "STUDIO_MISSING",
      ]);
      console.log(
        `Packed Studio incompatible-peer: ${manager} Node ${process.version}, install succeeded (exit 0); launch refused (${code})`,
      );
    }
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
