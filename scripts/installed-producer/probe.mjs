// Local installed-artifact test. Copy into a disposable, externally verified
// npm consumer before running. Neither this harness nor its fixture ships.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import console from "node:console";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const consumer = dirname(fileURLToPath(import.meta.url));
const carrier = join(
  consumer,
  "node_modules/@frontspan/first-generation-producer",
);
const core = join(consumer, "node_modules/@frontspan/core");
const resolveAsset = (name) => join(carrier, "dist/resolve", name);
const worker = resolveAsset("swagger-worker.mjs");
const trustedFiles = [
  worker,
  resolveAsset("swagger-draft4.mjs"),
  resolveAsset("draft-04.schema.json"),
  resolveAsset("decode.mjs"),
  resolveAsset("swagger-2.0.schema.json"),
];
const digest = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const fixture = JSON.stringify({
  swagger: "2.0",
  info: { title: "Widget pilot", version: "1.0.0" },
  basePath: "/",
  produces: ["application/json"],
  paths: {
    "/widgets/{id}": {
      get: {
        parameters: [
          { name: "id", in: "path", required: true, type: "string" },
        ],
        responses: {
          200: {
            description: "Widget",
            schema: { $ref: "#/definitions/Widget" },
          },
        },
      },
    },
    "/unrelated": {
      get: {
        responses: {
          200: { description: "Unrelated", schema: { type: "string" } },
        },
      },
    },
  },
  definitions: {
    Widget: {
      type: "object",
      required: ["id"],
      properties: { id: { type: "string" } },
      additionalProperties: false,
    },
  },
});
const selection = {
  id: "widgets.read",
  resourceId: "widgets",
  domain: "widgets",
  name: "readWidget",
  source: { method: "GET", path: "/widgets/{id}" },
  execution: { mode: "direct" },
  response: { kind: "data" },
  query: { kind: "none" },
  policyRef: "widgets.read",
};
const dep = (path) => join(carrier, "node_modules", path);
const bundled = readdirSync(join(carrier, "node_modules"));
for (const retired of [
  "@hyperjump",
  "content-type",
  "idn-hostname",
  "just-curry-it",
  "punycode",
  "uuid",
]) {
  assert.equal(bundled.includes(retired), false, `retired package: ${retired}`);
}
const scratch = join(consumer, "probe-input");
mkdirSync(scratch);
const paths = ["a", "b"].map((name) => {
  const root = join(scratch, name);
  mkdirSync(root);
  const input = join(root, "widgets.json");
  writeFileSync(input, fixture);
  return input;
});

const originalSpawn = childProcess.spawnSync;
const workerRuns = [];
childProcess.spawnSync = (command, args, options) => {
  if (args?.includes(worker)) workerRuns.push({ command, args, options });
  return originalSpawn(command, args, options);
};
syncBuiltinESMExports();

function refusal(result, code) {
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics.length, 1);
  if (code) assert.equal(result.diagnostics[0].code, code);
  assert.equal(JSON.stringify(result).includes(consumer), false);
}

// A test-only relative load of the co-emitted seam, never an application import.
await assert.rejects(
  import("@frontspan/first-generation-producer/dist/producer.mjs"),
  { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" },
);
const { captureSelectedSwagger, renderTypes } =
  await import("./node_modules/@frontspan/first-generation-producer/dist/producer.mjs");
const input = { rootFile: paths[0], rawDigest: digest(fixture), selection };
refusal(
  captureSelectedSwagger({ ...input, rawDigest: undefined }),
  "OAS_RAW_PIN_REQUIRED",
);
assert.equal(workerRuns.length, 0);
if (process.platform !== "darwin") {
  refusal(captureSelectedSwagger(input), "OAS_VALIDATOR_UNAVAILABLE");
  assert.equal(workerRuns.length, 0);
  console.log(
    "unsupported host refused; macOS positives and deny probes not run",
  );
} else {
  const results = [paths[0], paths[0], paths[1]].map((rootFile) => {
    const captured = captureSelectedSwagger({ ...input, rootFile });
    assert.equal(captured.ok, true, JSON.stringify(captured.diagnostics));
    const result = renderTypes(captured.value.ir, "src/generated");
    assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
    return result.value;
  });
  assert.deepEqual(results[0], results[1]);
  assert.deepEqual(results[0], results[2]);
  assert.deepEqual(results[0].artifacts.map(({ path }) => path).sort(), [
    "src/generated/index.ts",
    "src/generated/widgets/index.ts",
    "src/generated/widgets/types.ts",
  ]);
  assert.deepEqual(
    results[0].artifacts.map(({ digest }) => digest),
    [
      "sha256:93f3e65e637fee9a7aff37e60d35bab3a5c35d93052807eb2e931a85e8ffd917",
      "sha256:cdb7e129366af8303c23559be09a6be8f81ce574e6ad0c961f1da5b74bad1895",
      "sha256:17e4eb31cce2fe2b4f023794995deef2746b9159d5dcedebb4a93715b5b0a40b",
    ],
  );
  const rendered = results[0].artifacts
    .map(({ content }) => content)
    .join("\n");
  assert.match(rendered, /ReadWidgetInput/u);
  assert.doesNotMatch(rendered, /unrelated/iu);
  assert.equal(workerRuns.length, 3);
  assert.equal(workerRuns[0].options.input.subarray(4).toString(), fixture);

  const malformed = join(scratch, "malformed.json");
  writeFileSync(malformed, "{");
  refusal(
    captureSelectedSwagger({ ...input, rootFile: malformed }),
    "OAS_RAW_PIN_MISMATCH",
  );
  assert.equal(workerRuns.length, 3);
  const linked = join(scratch, "linked.json");
  symlinkSync(paths[0], linked);
  refusal(captureSelectedSwagger({ ...input, rootFile: linked }));
  assert.equal(workerRuns.length, 3);
  refusal(
    captureSelectedSwagger({
      ...input,
      selection: {
        ...selection,
        source: { method: "GET", path: "/not-selected" },
      },
    }),
  );

  // Each missing trusted file or checked dependency fails before dispatch.
  for (const path of [
    ...trustedFiles,
    dep("jsonschema"),
    dep("js-yaml"),
    dep("argparse"),
  ]) {
    const launches = workerRuns.length;
    renameSync(path, `${path}.disabled`);
    try {
      refusal(captureSelectedSwagger(input), "OAS_VALIDATOR_UNAVAILABLE");
      assert.equal(workerRuns.length, launches);
    } finally {
      renameSync(`${path}.disabled`, path);
    }
  }

  // Use flags captured from the real, successfully installed worker invocation.
  const { command, args, options } = workerRuns[0];
  const flags = args.slice(0, args.indexOf(worker));
  const readFlag = "--allow-fs-read=";
  assert.deepEqual(
    flags.filter((flag) => flag.startsWith(readFlag)).sort(),
    [
      ...trustedFiles,
      join(carrier, "package.json"),
      join(core, "package.json"),
      join(core, "dist/strict-json.js"),
      dep("jsonschema"),
      dep("js-yaml"),
    ]
      .map((path) => readFlag + path)
      .sort(),
  );
  function runProbe(prefix, script, targets) {
    const child = originalSpawn(
      command,
      [...prefix, "--input-type=module", "--eval", script, "--", ...targets],
      {
        encoding: "utf8",
        timeout: 5_000,
        env: options.env,
        cwd: options.cwd,
      },
    );
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stderr, "");
    return child.stdout.trim().split("\n");
  }
  const ancestor = join(dirname(consumer), "ancestor-sentinel");
  writeFileSync(ancestor, "synthetic");
  const writes = join(scratch, "denied-write");
  assert.deepEqual(
    runProbe(
      flags,
      `
    import { readFileSync, writeFileSync } from "node:fs";
    readFileSync(process.argv[2]);
    for (const path of process.argv.slice(3)) {
      try { readFileSync(path); console.log("unexpected read"); }
      catch (error) { console.log(error.code, error.permission); }
    }
    try { writeFileSync(process.argv[1], "synthetic"); console.log("unexpected write"); }
    catch (error) { console.log(error.code, error.permission); }
  `,
      [
        writes,
        worker,
        paths[0],
        ancestor,
        join(carrier, "dist/producer.mjs"),
        dep("argparse/package.json"),
        join(core, "dist/writer-api.js"),
      ],
    ),
    [
      ...Array(5).fill("ERR_ACCESS_DENIED FileSystemRead"),
      "ERR_ACCESS_DENIED FileSystemWrite",
    ],
  );
  // Same OS profile, with Node permissions removed only in this trusted probe
  // to distinguish OS denial from Node's own write/network denial.
  assert.deepEqual(
    runProbe(
      flags.slice(0, 3),
      `
    import { writeFileSync } from "node:fs";
    import { createServer } from "node:net";
    try { writeFileSync(process.argv[1], "synthetic"); console.log("unexpected write"); }
    catch (error) { console.log("write", error.code); }
    const server = createServer();
    server.once("error", (error) => console.log("listen", error.code));
    server.listen(0, "127.0.0.1", () => { console.log("unexpected listen"); server.close(); });
  `,
      [writes],
    ),
    ["write EPERM", "listen EPERM"],
  );
  assert.equal(existsSync(writes), false);
  for (const path of paths) assert.equal(readFileSync(path, "utf8"), fixture);
  console.log(
    JSON.stringify(
      {
        node: process.version,
        renderDigest: digest(JSON.stringify(results[0])),
        artifactDigests: results[0].artifacts.map(({ path, digest }) => [
          path,
          digest,
        ]),
        deniedReads: 5,
        nodeWriteDenied: true,
        osWriteDenied: true,
        osLoopbackBindDenied: true,
      },
      null,
      2,
    ),
  );
}
