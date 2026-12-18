import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { isUint8Array } from "node:util/types";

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
  OAS_VALIDATOR_UNAVAILABLE: "The Swagger validator sandbox is unavailable.",
  OAS_VALIDATOR_TIMEOUT: "The Swagger validator timed out.",
  OAS_VALIDATOR_OUTPUT: "The Swagger validator exceeded its output limit.",
  OAS_VALIDATOR_WORKER: "The Swagger validator worker failed.",
  OAS_VALIDATOR_IPC: "The Swagger validator protocol failed.",
};

export class SwaggerValidationError extends Error {
  /** @param {keyof typeof messages} code */
  constructor(code) {
    super(messages[code]);
    this.name = "SwaggerValidationError";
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
  const worker = fileURLToPath(
    new URL("./swagger-worker.mjs", import.meta.url),
  );
  const reads = new Set([
    worker,
    fileURLToPath(new URL("./decode.mjs", import.meta.url)),
    fileURLToPath(new URL("./swagger-2.0.schema.json", import.meta.url)),
    join(openapi, "package.json"),
    join(core, "package.json"),
    join(core, "dist/strict-json.js"),
  ]);
  for (const path of reads) {
    if (realpathSync(path) !== path || !statSync(path).isFile()) {
      throw new SwaggerValidationError("OAS_VALIDATOR_UNAVAILABLE");
    }
  }
  const { name } = JSON.parse(
    readFileSync(join(openapi, "package.json"), "utf8"),
  );
  const installed = name === "@frontspan/first-generation-producer";
  if (installed) {
    const coreManifest = JSON.parse(
      readFileSync(join(core, "package.json"), "utf8"),
    );
    if (
      !openapi.endsWith(
        `${sep}node_modules${sep}@frontspan${sep}first-generation-producer`,
      ) ||
      coreManifest.name !== "@frontspan/core" ||
      coreManifest.version !== "0.0.0"
    ) {
      throw new SwaggerValidationError("OAS_VALIDATOR_UNAVAILABLE");
    }
  } else if (
    name !== "@frontspan/openapi" ||
    realpathSync(join(localModules, "@frontspan/core")) !== core
  ) {
    throw new SwaggerValidationError("OAS_VALIDATOR_UNAVAILABLE");
  }

  // Grant individual installed package roots and the symlink spellings Node
  // uses to resolve them, never a workspace or virtual-store directory.
  /** @param {string} modules @param {string} name @param {string} version */
  function addPackage(
    modules,
    name,
    version,
    installedModules = localModules,
    grant = true,
  ) {
    const link = join(installed ? installedModules : modules, name);
    const root = realpathSync(link);
    const [bucket, directory, ...installedName] = relative(store, root).split(
      sep,
    );
    const key = `${name.replace("/", "+")}@${version}`;
    if (
      installed
        ? root !== link ||
          !statSync(root).isDirectory() ||
          realpathSync(join(root, "package.json")) !==
            join(root, "package.json")
        : directory !== "node_modules" ||
          installedName.join("/") !== name ||
          (bucket !== key && !bucket.startsWith(`${key}_`))
    ) {
      throw new SwaggerValidationError("OAS_VALIDATOR_UNAVAILABLE");
    }
    const manifest = JSON.parse(
      readFileSync(join(root, "package.json"), "utf8"),
    );
    if (manifest.name !== name || manifest.version !== version) {
      throw new SwaggerValidationError("OAS_VALIDATOR_UNAVAILABLE");
    }
    if (grant) {
      reads.add(link);
      reads.add(root);
    }
    return { root, modules: join(store, bucket, "node_modules") };
  }

  const browser = addPackage(localModules, "@hyperjump/browser", "1.6.0");
  const draft = addPackage(localModules, "@hyperjump/json-schema", "1.18.1");
  if (
    addPackage(draft.modules, "@hyperjump/browser", "1.6.0").root !==
    browser.root
  ) {
    throw new SwaggerValidationError("OAS_VALIDATOR_UNAVAILABLE");
  }
  for (const { modules } of [browser, draft]) {
    addPackage(modules, "@hyperjump/json-pointer", "1.1.4");
    addPackage(modules, "@hyperjump/uri", "1.4.1");
    addPackage(modules, "content-type", "1.0.5");
  }
  addPackage(draft.modules, "@hyperjump/pact", "1.5.1");
  addPackage(draft.modules, "just-curry-it", "5.3.0");
  addPackage(draft.modules, "uuid", "14.0.3");
  const formats = addPackage(
    draft.modules,
    "@hyperjump/json-schema-formats",
    "1.2.0",
  );
  addPackage(
    formats.modules,
    "@hyperjump/uri",
    "2.0.2",
    join(formats.root, "node_modules"),
  );
  const hostname = addPackage(formats.modules, "idn-hostname", "16.0.4");
  addPackage(hostname.modules, "punycode", "2.3.1");
  addPackage(localModules, "js-yaml", "5.5.0");
  // Verify the installed copy but do not grant reads to js-yaml's CLI dependency.
  if (installed)
    addPackage(localModules, "argparse", "3.0.4", localModules, false);

  // Node interprets a wildcard in a permission path as a pattern.
  const readFlags = [...reads].map((path) => {
    if (path.includes("*")) {
      throw new SwaggerValidationError("OAS_VALIDATOR_UNAVAILABLE");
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
    throw new SwaggerValidationError("OAS_VALIDATOR_WORKER");
  }
  if (result.error?.code === "ETIMEDOUT" || performance.now() >= deadline) {
    throw new SwaggerValidationError("OAS_VALIDATOR_TIMEOUT");
  }
  if (
    result.error?.code === "ENOBUFS" ||
    (result.stdout?.length ?? 0) + (result.stderr?.length ?? 0) > maxOutput
  ) {
    throw new SwaggerValidationError("OAS_VALIDATOR_OUTPUT");
  }
  if (result.error || result.status !== 0 || result.signal !== null) {
    throw new SwaggerValidationError("OAS_VALIDATOR_WORKER");
  }
  if (result.stderr.length === 0) {
    if (result.stdout.equals(accept)) return true;
    if (result.stdout.equals(reject)) return false;
  }
  throw new SwaggerValidationError("OAS_VALIDATOR_IPC");
}

export function createSwaggerValidator() {
  if (process.platform !== "darwin") {
    throw new SwaggerValidationError("OAS_VALIDATOR_UNAVAILABLE");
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
    if (!available)
      throw new SwaggerValidationError("OAS_VALIDATOR_UNAVAILABLE");
    args = launchArguments();
  } catch {
    throw new SwaggerValidationError("OAS_VALIDATOR_UNAVAILABLE");
  }

  /** @param {{bytes: Uint8Array, format: "json" | "yaml"}} input */
  return (input) => {
    let frame;
    let format;
    try {
      const bytes = input?.bytes;
      format = input?.format;
      if (!isUint8Array(bytes) || (format !== "json" && format !== "yaml")) {
        throw new SwaggerValidationError("OAS_VALIDATOR_IPC");
      }
      if (bytes.byteLength > maxBytes) return false;
      frame = Buffer.allocUnsafe(4 + bytes.byteLength);
      frame.writeUInt32BE(bytes.byteLength, 0);
      frame.set(bytes, 4);
    } catch {
      throw new SwaggerValidationError("OAS_VALIDATOR_IPC");
    }
    return run([...args, format], frame);
  };
}
