import console from "node:console";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

const root = fileURLToPath(new URL("../browser/", import.meta.url));
const scratch = fileURLToPath(new URL("../.cache/", import.meta.url));
const studioRequire = createRequire(import.meta.url);
const approvedLock =
  "02c87de1ab1f4d8c073d19328ed83a850dc3c97df15fb7386789e3beb4421786";
const digest = (path) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");
const denyNative = process.argv[2]?.match(
  /^--deny-native=(rolldown|oxide|lightningcss)$/,
)?.[1];

if (process.argv.length > 2 && (process.argv.length !== 3 || !denyNative)) {
  throw new Error("Unsupported Studio UI build argument");
}
if (
  process.platform !== "darwin" ||
  process.arch !== "arm64" ||
  !["24.22.3", "26.13.1"].includes(process.versions.node)
) {
  throw new Error(
    "Studio UI build is reviewed only on Darwin arm64 with pinned Node 24/26",
  );
}
if (
  !process.permission ||
  process.permission.has("child") ||
  process.permission.has("worker")
) {
  throw new Error(
    "Studio UI build requires Node permissions with child processes and workers denied",
  );
}
// This is a post-start invariant, not a defense against startup hooks. The
// supported launcher rejects overrides and clears the environment before exec.
// Darwin may supply this system text-encoding key even after exec with no env.
if (
  Object.keys(process.env).some((key) => key !== "__CF_USER_TEXT_ENCODING") ||
  process.execArgv.join(" ") !==
    "--permission --allow-addons --allow-fs-read=* --allow-fs-write=packages/studio/.cache --allow-fs-write=packages/studio/.cache/*"
) {
  throw new Error(
    "Use the trusted Studio UI launcher with its clean environment and fixed Node flags",
  );
}
if (
  digest(new URL("../../../pnpm-lock.yaml", import.meta.url)) !== approvedLock
) {
  throw new Error("Studio UI build requires the exact reviewed lockfile");
}

const blocked = new Set();
function refuse(reason) {
  blocked.add(reason);
  throw new Error(reason);
}
function rejectWasm(specifier) {
  if (
    /(?:^|[/:._-])(?:wasi|wasm(?:32)?)(?=$|[/?#._-])|(?:^|\/)@emnapi\//i.test(
      specifier,
    )
  ) {
    refuse("Denied WASI/WASM module: " + specifier);
  }
}

registerHooks({
  resolve(specifier, context, next) {
    // Vite eagerly probes its optional watcher even during a one-shot build.
    if (specifier === "fsevents") {
      throw Object.assign(
        new Error("File watching is disabled for the Studio UI build"),
        { code: "MODULE_NOT_FOUND" },
      );
    }
    rejectWasm(specifier);
    const result = next(specifier, context);
    rejectWasm(result.url);
    return result;
  },
  load(url, context, next) {
    rejectWasm(url);
    return next(url, context);
  },
});
Object.defineProperty(globalThis, "WebAssembly", {
  value: undefined,
  writable: false,
  configurable: false,
});

// Verify both resolvers honor this hook before any build dependency is imported.
for (const resolve of [studioRequire.resolve, import.meta.resolve]) {
  let denied = false;
  try {
    resolve("node:wasi");
  } catch (error) {
    denied = error.message === "Denied WASI/WASM module: node:wasi";
  }
  if (!denied)
    throw new Error(
      "Studio UI build requires effective CJS and ESM WASI denial",
    );
}
blocked.clear();

// Resolve from the actual dependency edges without evaluating their loaders, then
// verify the installed Darwin arm64 bytes against the reviewed frozen build inputs.
const from = (require, specifier) => createRequire(require.resolve(specifier));
const viteRequire = from(studioRequire, "vite/package.json");
const tailwindRequire = from(studioRequire, "@tailwindcss/vite");
const native = [
  [
    "rolldown",
    from(viteRequire, "rolldown"),
    "@rolldown/binding-darwin-arm64",
    "24738dd3f44f0fcdfb88e06521b6a54884c819c97df0f68050b30a893fbcb212",
  ],
  [
    "oxide",
    from(tailwindRequire, "@tailwindcss/oxide"),
    "@tailwindcss/oxide-darwin-arm64",
    "dc05e9a976b7a2827783baf6fcf3e3309740e68c45286d3acba0a80c18e2261e",
  ],
  [
    "lightningcss",
    from(viteRequire, "lightningcss"),
    "lightningcss-darwin-arm64",
    "aee1601d7145d89f262d4c777f308ef06ed53046ee49b780d31a98f02db2e253",
  ],
];
const allowed = new Map(
  native.map(([name, require, specifier, sha]) => {
    const path = realpathSync(require.resolve(specifier));
    if (!path.endsWith(".node") || digest(path) !== sha) {
      throw new Error("Unexpected native binding bytes: " + name);
    }
    return [path, name];
  }),
);
const loaded = new Set();
const dlopen = process.dlopen.bind(process);
Object.defineProperty(process, "dlopen", {
  configurable: false,
  writable: false,
  value(module, filename, ...options) {
    const name =
      typeof filename === "string" && allowed.get(realpathSync(filename));
    if (!name) refuse("Unapproved native addon");
    if (name === denyNative) refuse("Simulated native load failure: " + name);
    const result = dlopen(module, filename, ...options);
    loaded.add(name);
    return result;
  },
});

// This is a fail-closed policy for the reviewed build path, not containment of
// arbitrary JS or native addons. Keep the Node package's build and pack separate.
try {
  const { build } = await import("vite");
  const { default: react } = await import("@vitejs/plugin-react");
  const { default: tailwind } = await import("@tailwindcss/vite");
  const bundles = await build({
    root,
    configFile: false,
    envDir: false,
    publicDir: false,
    plugins: [react(), tailwind()],
    build: { write: false, sourcemap: false, cssMinify: "lightningcss" },
  });
  if (blocked.size || denyNative || loaded.size !== allowed.size) {
    throw new Error(
      "Studio UI build did not complete with all approved native bindings",
    );
  }
  const files = (Array.isArray(bundles) ? bundles : [bundles]).flatMap(
    (bundle) => bundle.output,
  );
  for (const { fileName } of files) {
    if (
      fileName !== "index.html" &&
      !/^assets\/[\w-]+\.(?:js|css)$/.test(fileName)
    ) {
      throw new Error("Unexpected Studio UI artifact name: " + fileName);
    }
  }
  mkdirSync(scratch, { recursive: true });
  const out = mkdtempSync(join(scratch, "ui-native-"));
  mkdirSync(join(out, "assets"));
  for (const file of files) {
    writeFileSync(
      join(out, file.fileName),
      file.type === "chunk" ? file.code : file.source,
      { flag: "wx" },
    );
  }
  console.log("Verified native bindings: " + [...loaded].sort().join(", "));
  console.log("Studio stub UI: " + out);
} catch (error) {
  for (const reason of blocked) console.error(reason);
  throw error;
}
