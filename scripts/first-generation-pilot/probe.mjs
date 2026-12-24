// Run only from an externally verified install. Pins observed here are unsigned
// proposal data, never eligibility, explicit approval or a baseline capture.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import console from "node:console";
import { createHash } from "node:crypto";
import {
  appendFile,
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import process from "node:process";
import { URL } from "node:url";
import { loadConfig as loadArchivedConfig } from "@frontspan/core/config";
import { loadEffectiveConfig } from "./node_modules/@frontspan/first-generation-producer/dist/core/load-config.js";
import { captureFirstGenerationConfig } from "./node_modules/@frontspan/first-generation-producer/dist/core/config-plan.js";
import {
  captureFirstGenerationInput,
  observeFirstGenerationTargets,
  observeFirstGenerationWriter,
} from "./node_modules/@frontspan/first-generation-producer/dist/core/sync-journal.mjs";
import { projectFirstGenerationSnapshot } from "./node_modules/@frontspan/first-generation-producer/dist/codegen/sync/first-generation.js";
import { captureSelectedSwagger } from "./node_modules/@frontspan/first-generation-producer/dist/producer.mjs";
import {
  options,
  replayProposal,
} from "./node_modules/@frontspan/first-generation-producer/dist/recapture.mjs";
import { runPilot } from "./node_modules/@frontspan/first-generation-producer/dist/pilot-cli.mjs";

const output = await realpath(process.argv[2]);
const hash = (data) =>
  `sha256:${createHash("sha256").update(data).digest("hex")}`;
const rawPath = "frontspan/contracts/widgets.swagger.json";
const baseline = "frontspan/frontspan.lock.json";
const generatedRoot = "src/generated";
const controls = [];
const observations = [];
let verified;
let unsigned;

async function digestTree(root, path = "") {
  const rows = [];
  for (const name of (await readdir(join(root, path))).sort()) {
    const rel = `${path}${name}`;
    const at = join(root, rel);
    const entry = await lstat(at);
    if (entry.isDirectory())
      rows.push(rel, ...(await digestTree(root, `${rel}/`)));
    else {
      assert(entry.isFile());
      rows.push([rel, hash(await readFile(at))]);
    }
  }
  return rows;
}

for (const name of ["app-a", "app-b"]) {
  const root = join(output, name);
  const before = await digestTree(root);
  const archived = await loadArchivedConfig(root);
  assert.equal(archived.ok, false);
  assert.deepEqual(
    archived.diagnostics.map(({ code, document, pointer }) => [
      code,
      document,
      pointer,
    ]),
    [["CFG_SCHEMA_INVALID", "resource", "/upstream"]],
  );
  const loaded = await loadEffectiveConfig(root, options);
  assert(loaded.ok, JSON.stringify(loaded));
  assert.equal(loaded.config.endpoints[0].executionMode, "types-only");
  assert.deepEqual(loaded.config.resources, [
    { id: "widgets", provenance: {} },
  ]);
  const { config, effective, revision } = await captureFirstGenerationConfig(
    root,
    options,
    "absent",
  );
  const initial = await observeFirstGenerationWriter(root);
  const { projectBinding } = initial;
  const rawDigest = (
    await captureFirstGenerationInput(root, projectBinding, rawPath)
  ).digest;
  const endpoint = config.endpoints[0].value;
  const raw = captureSelectedSwagger({
    rootFile: join(root, rawPath),
    rawDigest,
    selection: { ...endpoint, policyRef: endpoint.id },
  });
  assert(raw.ok, JSON.stringify(raw.diagnostics));
  const { catalog, operationFindings, ir, basePath } = raw.value;
  assert.equal(Object.keys(catalog.sources.widgets.operations).length, 2);
  assert.deepEqual(Object.keys(ir.endpoints), ["widgets.read"]);
  const snapshot = projectFirstGenerationSnapshot({
    resourceId: "widgets",
    catalog,
    operationFindings,
    selectedIR: ir,
    basePath,
  });
  assert(snapshot.ok, JSON.stringify(snapshot.diagnostics));
  const snapshotDigest = hash(snapshot.value);
  const inputs = {
    root,
    config,
    effective,
    rawPath,
    snapshotBytes: snapshot.value,
    generatedRoot,
  };
  const pins = { rawDigest, snapshotDigest };
  const proposal = replayProposal(pins, inputs);
  assert(proposal.ok, JSON.stringify(proposal));
  assert.deepEqual(replayProposal(pins, inputs), proposal);
  const { nextArtifacts, nextLockText } = proposal.evidence;
  const carrier = new URL(
    "./node_modules/@frontspan/first-generation-producer/",
    import.meta.url,
  );
  const installedVersion = async (path) =>
    JSON.parse(await readFile(new URL(path, carrier), "utf8")).version;
  assert.deepEqual(JSON.parse(nextLockText).toolchain, {
    frontspan: await installedVersion("package.json"),
    parser: await installedVersion("node_modules/jsonschema/package.json"),
    // Built-in implementations; the carrier ships no external formatter.
    emitter: "0.0.0",
    formatter: "0.0.0",
  });
  const files = Object.keys(nextArtifacts).sort();
  assert.deepEqual(files, [
    "src/generated/index.ts",
    "src/generated/widgets/index.ts",
    "src/generated/widgets/types.ts",
  ]);
  const concatenated = Object.values(nextArtifacts).join("\n");
  assert.match(concatenated, /ReadWidgetInput/u);
  assert.doesNotMatch(concatenated, /unrelated/u);
  await observeFirstGenerationTargets(
    root,
    projectBinding,
    generatedRoot,
    [...files, baseline],
    0,
  );
  if (verified) assert.deepEqual(verified, proposal);
  else verified = proposal;

  const wrong = hash("not the captured bytes");
  for (const [label, actual, code] of [
    [
      "wrong-raw-pin",
      replayProposal({ ...pins, rawDigest: wrong }, inputs),
      "OAS_RAW_PIN_MISMATCH",
    ],
    [
      "wrong-snapshot-pin",
      replayProposal({ ...pins, snapshotDigest: wrong }, inputs),
      "FIRST_SNAPSHOT_MISMATCH",
    ],
    [
      "missing-snapshot",
      replayProposal(pins, { ...inputs, snapshotBytes: undefined }),
      "FIRST_SNAPSHOT_MISSING",
    ],
  ]) {
    assert.deepEqual(actual, { ok: false, code }, label);
    if (name === "app-a") controls.push(label);
  }
  const bin = join(
    dirname(process.argv[1]),
    "node_modules/@frontspan/first-generation-producer/dist/pilot-cli.mjs",
  );
  const args = ["generate", "--cwd", root, "--endpoint", "widgets.read"];
  const receipt = join(output, "must-not-exist.json");
  const result = spawnSync(bin, [...args, "--unsigned-proposal"], {
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const summary = JSON.parse(result.stdout);
  assert.deepEqual(summary, {
    ok: true,
    status: "unsigned-proposal",
    authorized: false,
    snapshotDigest,
    artifacts: summary.artifacts,
  });
  assert.deepEqual(summary.artifacts.map(({ path }) => path).sort(), files);
  for (const { path, digest } of summary.artifacts)
    assert.equal(digest, hash(nextArtifacts[path]));
  if (unsigned) assert.deepEqual(summary, unsigned);
  else unsigned = summary;

  // An explicitly unavailable capture is not evidence. Reaching the callback
  // proves that the installed check passed the compatible current-config read.
  let checks = 0;
  assert.deepEqual(
    await runPilot([...args, "--check"], {
      captureBaseline(request) {
        assert.deepEqual(request, { root, endpointId: "widgets.read" });
        checks++;
        return null;
      },
    }),
    { ok: false, code: "baseline-authority-unavailable" },
  );
  assert.equal(checks, 1);

  for (const [label, extra, code] of [
    ["no-preview-authority", [], "first-generation-authority-unavailable"],
    ["approval-without-apply", ["--approve", wrong], "PILOT_USAGE"],
    [
      "apply-without-approval",
      ["--apply", "--receipt-file", receipt],
      "PILOT_USAGE",
    ],
    [
      "apply-check-conflict",
      ["--apply", "--approve", wrong, "--receipt-file", receipt, "--check"],
      "PILOT_USAGE",
    ],
    [
      "no-apply-authority",
      ["--apply", "--approve", wrong, "--receipt-file", receipt],
      "first-generation-authority-unavailable",
    ],
    ["unsupported-selection", ["--endpoint", "widgets.other"], "PILOT_USAGE"],
    [
      "proposal-check-conflict",
      ["--unsigned-proposal", "--check"],
      "PILOT_USAGE",
    ],
    [
      "proposal-apply-conflict",
      [
        "--unsigned-proposal",
        "--apply",
        "--approve",
        wrong,
        "--receipt-file",
        receipt,
      ],
      "PILOT_USAGE",
    ],
    ["no-baseline-authority", ["--check"], "baseline-authority-unavailable"],
  ]) {
    const result = spawnSync(bin, [...args, ...extra], {
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, "");
    assert.deepEqual(JSON.parse(result.stderr), { ok: false, code }, label);
    if (name === "app-a") controls.push(label);
  }
  const phases = [];
  assert.equal(
    (
      await runPilot(args, {
        verifyAuthority: ({ phase }) => {
          phases.push(phase);
          return null;
        },
      })
    ).ok,
    false,
  );
  assert.deepEqual(phases, ["preview"]);
  await assert.rejects(lstat(receipt), { code: "ENOENT" });
  assert.deepEqual(before, await digestTree(root));
  assert.deepEqual(initial, await observeFirstGenerationWriter(root));
  if (name === "app-a") {
    // Valid direct config with the exact same tuple must fail before custody.
    const direct = join(output, "same-selection-direct");
    await cp(root, direct, {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
    const resourcePath = join(direct, "frontspan/resources/widgets.json");
    const endpointPath = join(direct, "frontspan/endpoints/widgets/read.json");
    const authoredResource = JSON.parse(await readFile(resourcePath, "utf8"));
    const authoredEndpoint = JSON.parse(await readFile(endpointPath, "utf8"));
    const literal = (value) => ({ kind: "literal", value });
    await writeFile(
      resourcePath,
      JSON.stringify({
        ...authoredResource,
        upstream: { baseUrl: literal("https://upstream.example.invalid") },
        direct: {
          allowed: true,
          publicBaseUrl: literal("https://public.example.invalid"),
        },
      }),
    );
    await writeFile(
      endpointPath,
      JSON.stringify({
        ...authoredEndpoint,
        execution: { mode: "direct" },
      }),
    );
    const directBefore = await digestTree(direct);
    const validDirect = await loadEffectiveConfig(direct, options);
    assert(validDirect.ok, JSON.stringify(validDirect));
    assert.equal(validDirect.config.endpoints[0].executionMode, "direct");
    const directCheck = [
      "generate",
      "--cwd",
      direct,
      "--endpoint",
      "widgets.read",
      "--check",
    ];
    assert.deepEqual(await runPilot(directCheck), {
      ok: false,
      code: "baseline-authority-unavailable",
    });
    let directCaptures = 0;
    assert.deepEqual(
      await runPilot(directCheck, {
        captureBaseline() {
          directCaptures++;
          return null;
        },
      }),
      { ok: false, reason: "invalid-baseline" },
    );
    assert.equal(directCaptures, 0);
    assert.deepEqual(await digestTree(direct), directBefore);
    controls.push("same-selection-direct-refused-before-custody");
    for (const [label, path, code] of [
      [
        "different-authored-bytes",
        "frontspan.config.json",
        "PILOT_SCOPE_MISMATCH",
      ],
      ["different-raw-bytes", rawPath, "OAS_RAW_PIN_MISMATCH"],
    ]) {
      const changed = join(output, label);
      await cp(root, changed, {
        recursive: true,
        errorOnExist: true,
        force: false,
      });
      const input = join(changed, path);
      await appendFile(input, "\n");
      const changedBefore = await digestTree(changed);
      const refused = spawnSync(
        bin,
        [
          "generate",
          "--cwd",
          changed,
          "--endpoint",
          "widgets.read",
          "--unsigned-proposal",
        ],
        {
          encoding: "utf8",
          timeout: 15_000,
        },
      );
      assert.equal(refused.status, 2, refused.stderr);
      assert.equal(refused.stdout, "");
      assert.deepEqual(JSON.parse(refused.stderr), { ok: false, code });
      assert.deepEqual(await digestTree(changed), changedBefore);
      controls.push(label);
    }
  }
  observations.push({
    name,
    projectBinding,
    revision,
    rawDigest,
    snapshotDigest,
    proposedLockDigest: hash(nextLockText),
    configDigest: proposal.evidence.configDigest,
    policyDigest: JSON.parse(nextLockText).policyDigest,
    artifacts: Object.fromEntries(
      files.map((file) => [file, hash(nextArtifacts[file])]),
    ),
  });
}

// Separate compile-only outputs; never materialize a baseline in these roots.
for (const [file, content] of Object.entries(verified.evidence.nextArtifacts)) {
  const dest = join(output, "rendered-evidence", file);
  await mkdir(dirname(dest), { recursive: true });
  await writeFile(dest, content, { flag: "wx" });
}
console.log(
  JSON.stringify(
    { authorized: false, unsigned, observations, controls },
    null,
    2,
  ),
);
