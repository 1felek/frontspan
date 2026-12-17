import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import console from "node:console";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

const baseline = fileURLToPath(new URL("../existing-next/", import.meta.url));
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const cliName = "@frontspan/cli";
const coreName = "@frontspan/core";
const pins = {
  [cliName]: "0.0.0",
  [coreName]: "0.0.0",
  commander: "15.1.0",
};
const archives = {
  [cliName]: "frontspan-cli-0.0.0.tgz",
  [coreName]: "frontspan-core-0.0.0.tgz",
  commander: "commander-15.1.0.tgz",
};

assert.equal(process.argv.length, 3, "Usage: node verify.mjs <external-app>");
const app = realpathSync(process.argv[2]);
const appFiles = (root) =>
  readdirSync(join(root, "app"), { recursive: true }).sort();
assert.deepEqual(appFiles(app), appFiles(baseline));
for (const file of [
  ".gitignore",
  "README.md",
  "tsconfig.json",
  ...appFiles(app).map((name) => join("app", name)),
]) {
  assert.deepEqual(
    readFileSync(join(app, file)),
    readFileSync(join(baseline, file)),
    file,
  );
}
const manifest = readJson(join(baseline, "package.json"));
assert.deepEqual(readJson(join(app, "package.json")), {
  ...manifest,
  devDependencies: { ...manifest.devDependencies, ...pins },
});

const lockPath = join(app, "package-lock.json");
const previous = readJson(join(baseline, "package-lock.json"));
const lock = readJson(lockPath);
assert.equal(lock.lockfileVersion, 3);
const additions = {};
for (const [name, version] of Object.entries(pins)) {
  const key = `node_modules/${name}`;
  const entry = lock.packages[key];
  assert.equal(entry.version, version);
  assert.equal(entry.dev, true);
  assert.equal(entry.resolved, `file:../artifacts/${archives[name]}`);
  const bytes = readFileSync(join(app, "..", "artifacts", archives[name]));
  assert.equal(
    entry.integrity,
    `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
  );
  assert.deepEqual(
    entry.dependencies,
    name === cliName
      ? { [coreName]: pins[coreName], commander: pins.commander }
      : undefined,
  );
  const installed = readJson(join(app, key, "package.json"));
  assert.equal(installed.name, name);
  assert.equal(installed.version, version);
  additions[key] = entry;
}
assert.deepEqual(lock, {
  ...previous,
  packages: {
    ...previous.packages,
    "": {
      ...previous.packages[""],
      devDependencies: { ...previous.packages[""].devDependencies, ...pins },
    },
    ...additions,
  },
});
execFileSync("npm", ["ls", "--all", "--offline"], { cwd: app });
console.log(
  "Baseline files, manifest pins, npm v3 lock delta and installed tree verified.",
);

const config = readJson(
  fileURLToPath(new URL("./frontspan.config.json", import.meta.url)),
);
assert.deepEqual(readJson(join(app, "frontspan.config.json")), config);
const bin = join(app, "node_modules", ".bin", "frontspan");
const env = { ...process.env };
delete env.FRONTSPAN_ENV;
function run(command, cwd, expectedStatus, expectedCode) {
  const result = spawnSync(bin, [command, "--cwd", cwd, "--json"], {
    cwd: app,
    env,
    encoding: "utf8",
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, expectedStatus, result.stdout || result.stderr);
  assert.equal(result.stderr, "");
  const json = JSON.parse(result.stdout);
  assert.equal(json.schemaVersion, 1);
  assert.equal(json.command, command);
  assert.equal(json.ok, expectedStatus === 0);
  if (expectedCode) {
    assert(
      json.diagnostics.some(
        ({ code, message }) => code === expectedCode && message.length > 0,
      ),
      result.stdout,
    );
    assert(
      !result.stdout.includes(cwd),
      "Diagnostic disclosed the selected path",
    );
  } else {
    assert.deepEqual(json.diagnostics, []);
  }
  console.log(
    `${command}: exit ${expectedStatus}${expectedCode ? ` (${expectedCode})` : ""}`,
  );
  return json.data;
}

const doctor = run("doctor", app, 0);
assert.deepEqual(doctor.configuration, { ok: true, profile: null });
assert.equal(doctor.project.workspace, "standalone");
assert.equal(doctor.project.packageManager, "npm");
assert.equal(doctor.project.nextVersion, manifest.dependencies.next);
assert.equal(doctor.project.appDirectory, "app");
for (const name of [cliName, coreName]) {
  assert(Object.hasOwn(doctor.project.modules, name), `Doctor omitted ${name}`);
}
for (const [name, fact] of Object.entries(doctor.project.modules)) {
  if (name === cliName || name === coreName) {
    assert.deepEqual(fact, {
      declaration: "exact",
      declaredVersion: pins[name],
      section: "devDependencies",
      overridden: false,
      installation: "present",
      installedVersion: pins[name],
    });
  } else {
    assert.equal(fact.declaration, "absent");
    assert.equal(fact.installation, "absent");
  }
}
assert.deepEqual(run("validate", app, 0), { profile: null });
run("doctor", join(app, "app"), 2, "MANIFEST_MISSING");
run("validate", join(app, "app"), 2, "CFG_MISSING_ROOT");

const extraLock = join(app, "pnpm-lock.yaml");
writeFileSync(extraLock, "lockfileVersion: '9.0'\n", { flag: "wx" });
try {
  run("doctor", app, 2, "MANAGER_AMBIGUOUS");
} finally {
  rmSync(extraLock);
}
assert(!existsSync(extraLock));

const scratch = realpathSync(
  mkdtempSync(join(tmpdir(), "frontspan-106-controls-")),
);
try {
  const path = join(scratch, "frontspan.config.json");
  writeFileSync(path, JSON.stringify({ ...config, project: { name: 42 } }));
  run("validate", scratch, 2, "CFG_SCHEMA_INVALID");
  writeFileSync(
    path,
    JSON.stringify({
      ...config,
      presets: [{ package: "@example/frontspan-preset", version: "1.0.0" }],
    }),
  );
  run("validate", scratch, 2, "CFG_PRESET_EVIDENCE");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
