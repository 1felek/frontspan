import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { isUint8Array } from "node:util/types";

import { assets } from "./assets.mjs";

const sandbox = "/usr/bin/sandbox-exec";
const profile =
  "(version 1) (allow default) (deny network*) (deny file-write*)";
const env = Object.freeze({ LANG: "C", NODE_DISABLE_COMPILE_CACHE: "1" });
const maxBytes = 1024 ** 2;
const maxOutput = 1024 ** 2;
// Keep headroom for the native pipe collector's threshold-crossing read.
const outputWatchdog = maxOutput / 2;
const deadlineMs = 15_000;
// Leave time inside the wall budget for SIGKILL and pipe/process cleanup.
const watchdogMs = 14_750;
const accept = Buffer.from("1\n");
const reject = Buffer.from("0\n");
const launchPrefix = [
  "-p",
  profile,
  process.execPath,
  "--permission",
  "--no-global-search-paths",
  "--no-addons",
  "--max-old-space-size=128",
];

const messages = {
  OAS_VALIDATOR_UNAVAILABLE: "The OAS 3.0 validator sandbox is unavailable.",
  OAS_VALIDATOR_TIMEOUT: "The OAS 3.0 validator timed out.",
  OAS_VALIDATOR_OUTPUT: "The OAS 3.0 validator exceeded its output limit.",
  OAS_VALIDATOR_WORKER: "The OAS 3.0 validator worker failed.",
  OAS_VALIDATOR_IPC: "The OAS 3.0 validator protocol failed.",
};

export class ValidationError extends Error {
  /** @param {keyof typeof messages} code */
  constructor(code) {
    super(messages[code]);
    this.name = "ValidationError";
    /** @readonly */
    this.code = code;
    Object.defineProperty(this, "code", {
      writable: false,
      configurable: false,
    });
  }
}

function launchArguments() {
  const openapi = fileURLToPath(new URL("../../", import.meta.url)).replace(
    /\/$/u,
    "",
  );
  const localModules = join(openapi, "node_modules");
  const store = join(openapi, "../../node_modules/.pnpm");
  const core = join(openapi, "../core");
  const directory = fileURLToPath(new URL("./", import.meta.url));
  const worker = join(directory, "worker.mjs");
  const reads = new Set([
    worker,
    ...["adapter.mjs", "assets.mjs", "decode.mjs", "forms.mjs"].map((name) =>
      join(directory, name),
    ),
    ...assets.map((asset) => asset.path),
    join(openapi, "src/resolve/decode.mjs"),
    join(openapi, "package.json"),
    join(core, "package.json"),
    join(core, "dist/strict-json.js"),
  ]);
  function requireFile(path) {
    if (realpathSync(path) !== path || !statSync(path).isFile())
      throw new ValidationError("OAS_VALIDATOR_UNAVAILABLE");
  }
  for (const path of reads) requireFile(path);
  function verifyManifest(root, name, version) {
    const path = join(root, "package.json");
    requireFile(path);
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    if (manifest.name !== name || manifest.version !== version)
      throw new ValidationError("OAS_VALIDATOR_UNAVAILABLE");
  }
  verifyManifest(openapi, "@frontspan/openapi", "0.0.0");
  verifyManifest(core, "@frontspan/core", "0.0.0");
  if (realpathSync(join(localModules, "@frontspan/core")) !== core)
    throw new ValidationError("OAS_VALIDATOR_UNAVAILABLE");

  // Workspace only. Grant each runtime package and its resolution spelling,
  // never the store, the workspace, or js-yaml's CLI dependency.
  function verifyPackage(modules, name, version, grant) {
    const link = join(modules, name);
    const root = realpathSync(link);
    if (root !== join(store, name + "@" + version, "node_modules", name))
      throw new ValidationError("OAS_VALIDATOR_UNAVAILABLE");
    verifyManifest(root, name, version);
    if (grant) {
      reads.add(link);
      reads.add(root);
    }
  }
  verifyPackage(localModules, "jsonschema", "1.5.0", true);
  verifyPackage(localModules, "js-yaml", "5.5.0", true);
  verifyPackage(
    join(store, "js-yaml@5.5.0/node_modules"),
    "argparse",
    "3.0.4",
    false,
  );

  // Node interprets a wildcard in a permission path as a pattern.
  const readFlags = [...reads].map((path) => {
    if (path.includes("*")) {
      throw new ValidationError("OAS_VALIDATOR_UNAVAILABLE");
    }
    return `--allow-fs-read=${path}`;
  });
  return [...launchPrefix, ...readFlags, worker];
}

/** @param {string[]} args @param {Buffer} input */
function run(args, input) {
  const deadline = performance.now() + deadlineMs;
  let result;
  try {
    result = spawnSync(sandbox, args, {
      cwd: "/",
      env,
      input,
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: outputWatchdog,
      timeout: watchdogMs,
      killSignal: "SIGKILL",
    });
  } catch {
    throw new ValidationError("OAS_VALIDATOR_WORKER");
  }
  if (result.error?.code === "ETIMEDOUT" || performance.now() >= deadline) {
    throw new ValidationError("OAS_VALIDATOR_TIMEOUT");
  }
  if (
    result.error?.code === "ENOBUFS" ||
    (result.stdout?.length ?? 0) + (result.stderr?.length ?? 0) > maxOutput
  ) {
    throw new ValidationError("OAS_VALIDATOR_OUTPUT");
  }
  if (result.error || result.status !== 0 || result.signal !== null) {
    throw new ValidationError("OAS_VALIDATOR_WORKER");
  }
  if (result.stderr.length === 0) {
    if (result.stdout.equals(accept)) return true;
    if (result.stdout.equals(reject)) return false;
  }
  throw new ValidationError("OAS_VALIDATOR_IPC");
}

export function createValidator() {
  if (process.platform !== "darwin") {
    throw new ValidationError("OAS_VALIDATOR_UNAVAILABLE");
  }
  let args;
  try {
    // Test actual sandbox and Node flag availability before any filesystem
    // setup. The probe does not load validator modules or consume a document.
    const available = run(
      [
        ...launchPrefix,
        "--eval",
        'if (process.permission) process.stdout.write("1\\n");',
      ],
      Buffer.alloc(0),
    );
    if (!available) throw new ValidationError("OAS_VALIDATOR_UNAVAILABLE");
    args = launchArguments();
  } catch {
    throw new ValidationError("OAS_VALIDATOR_UNAVAILABLE");
  }

  /** @param {{bytes: Uint8Array, format: "json" | "yaml"}} input */
  return (input) => {
    let frame;
    let format;
    try {
      const bytes = input?.bytes;
      format = input?.format;
      if (!isUint8Array(bytes) || (format !== "json" && format !== "yaml")) {
        throw new ValidationError("OAS_VALIDATOR_IPC");
      }
      if (bytes.byteLength > maxBytes) return false;
      frame = Buffer.alloc(4 + bytes.byteLength);
      frame.writeUInt32BE(bytes.byteLength, 0);
      frame.set(bytes, 4);
    } catch {
      throw new ValidationError("OAS_VALIDATOR_IPC");
    }
    return run([...args, format], frame);
  };
}
