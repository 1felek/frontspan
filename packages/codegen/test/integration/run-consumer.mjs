import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { URL } from "node:url";

/** @typedef {{readonly path: string, readonly content: string}} Source */
/** @typedef {{readonly ok: true, readonly value: readonly Source[]} | {readonly ok: false}} Generation */
/** @typedef {{readonly positive: Source, readonly negative?: Source}} Consumer */

export function pinnedCompiler() {
  const manifest = new URL("../../../../package.json", import.meta.url);
  const require = createRequire(manifest);
  const pin = JSON.parse(readFileSync(manifest, "utf8")).devDependencies
    .typescript;
  assert.equal(
    require("typescript/package.json").version,
    pin,
    "Expected the workspace TypeScript pin",
  );
  return require.resolve("typescript/bin/tsc");
}

/** @param {string} phase @param {string[]} args @param {string} cwd @param {boolean} [denyNetwork] */
function run(phase, args, cwd, denyNetwork = false) {
  const command = denyNetwork ? "/usr/bin/sandbox-exec" : process.execPath;
  const argv = denyNetwork
    ? [
        "-p",
        "(version 1) (allow default) (deny network*) (deny file-write*)",
        process.execPath,
        ...args,
      ]
    : args;
  const result = spawnSync(command, argv, {
    cwd,
    env: { NODE_DISABLE_COMPILE_CACHE: "1" },
    encoding: "utf8",
    timeout: 30_000,
  });
  if (result.error)
    throw new Error(`${phase}: ${result.error.message}`, {
      cause: result.error,
    });
  assert.equal(
    result.status,
    0,
    `${phase} failed${result.signal ? ` (${result.signal})` : ""}\n${result.stdout}${result.stderr}`,
  );
}

/** @param {Source} source */
function checkSource({ path, content }) {
  assert(
    /\.(?:ts|mts)$/.test(path) &&
      !/\.d\.(?:ts|mts)$/.test(path) &&
      !path.includes("\0") &&
      path.split("/").every((part) => part && !/[<>:"\\|?*]|[. ]$/.test(part)),
    `Expected a project-relative POSIX TypeScript source path: ${path}`,
  );
  assert.equal(typeof content, "string", `Expected source text for ${path}`);
}

/**
 * Stage trusted synthetic output and independent consumer sources, never a raw draft.
 * Consumer controls use `// @ts-expect-error` on intentional errors. A separate
 * negative source, when provided, is typechecked without emit and never run.
 * This helper does not validate generation metadata. The optional profile
 * isolates only the compiled consumer, not the pinned compiler.
 *
 * @param {Generation} generation Finalizer outcome from the generation pipeline.
 * @param {Consumer} [consumer] Required on success; ignored on failure.
 * @param {boolean} [denyNetwork] Run the compiled consumer under the reviewed macOS no-network/no-write profile.
 * @returns {{staged: true} | {staged: false}}
 */
export function runConsumer(generation, consumer, denyNetwork = false) {
  if (generation.ok === false) {
    assert(
      !("value" in generation),
      "Failed generation must not carry artifacts",
    );
    return { staged: false };
  }
  assert.equal(generation.ok, true);
  assert(
    consumer,
    "Successful generation requires positive and negative consumer sources",
  );

  const { positive, negative } = consumer;
  const paths = new Set();
  const sources = [
    ...generation.value,
    positive,
    ...(negative ? [negative] : []),
  ];
  for (const source of sources) {
    checkSource(source);
    const key = source.path.toLowerCase();
    assert(!paths.has(key), `Duplicate staging path: ${source.path}`);
    paths.add(key);
  }
  assert(
    /^\s*\/\/\s*@ts-expect-error\b/m.test((negative ?? positive).content),
    "Negative consumer must assert an intentional type error",
  );

  const compiler = pinnedCompiler();
  const temp = mkdtempSync(join(tmpdir(), "frontspan-codegen-consumer-"));
  try {
    writeFileSync(
      join(temp, "package.json"),
      '{"private":true,"type":"module"}\n',
    );
    const positiveSources = [...generation.value, positive];

    /** @param {Source} source */
    function stage({ path, content }) {
      const file = join(temp, "project", path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content, { encoding: "utf8", flag: "wx" });
    }

    /** @param {string} phase @param {readonly Source[]} sources @param {boolean} noEmit */
    function compile(phase, sources, noEmit) {
      writeFileSync(
        join(temp, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            exactOptionalPropertyTypes: true,
            noUncheckedIndexedAccess: true,
            module: "NodeNext",
            moduleResolution: "NodeNext",
            target: "ES2024",
            verbatimModuleSyntax: true,
            types: [],
            rootDir: "project",
            outDir: "dist",
            noEmitOnError: true,
            noEmit,
          },
          files: sources.map(({ path }) => `./project/${path}`),
        }),
      );
      run(
        phase,
        [compiler, "--project", "tsconfig.json", "--pretty", "false"],
        temp,
      );
    }

    for (const source of positiveSources) stage(source);
    compile("Positive consumer compilation", positiveSources, false);
    if (negative) {
      stage(negative);
      compile("Negative consumer typecheck", sources, true);
    }
    const entry = positive.path.replace(/\.(m?)ts$/, ".$1js");
    run(
      "Compiled ESM consumer",
      ["--no-strip-types", join(temp, "dist", entry)],
      temp,
      denyNetwork,
    );
    return { staged: true };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
