// Run only from an externally verified install. Pins observed here are unsigned
// proposal data, never eligibility, explicit approval or a baseline capture.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import console from "node:console";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import process from "node:process";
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
  const snapshotPath = `frontspan/contracts/.snapshots/widgets/${snapshotDigest.slice(7)}.json`;
  // Manual fixture setup for separate review, never inside preview/apply.
  await mkdir(dirname(join(root, snapshotPath)), { recursive: true });
  await writeFile(join(root, snapshotPath), snapshot.value, { flag: "wx" });
  const before = await digestTree(root);
  const captured = await captureFirstGenerationInput(
    root,
    projectBinding,
    snapshotPath,
  );
  assert.equal(snapshotDigest, captured.digest);
  const inputs = {
    root,
    config,
    effective,
    rawPath,
    snapshotBytes: captured.bytes,
    generatedRoot,
  };
  const pins = { rawDigest, snapshotDigest };
  const proposal = replayProposal(pins, inputs);
  assert(proposal.ok, JSON.stringify(proposal));
  assert.deepEqual(replayProposal(pins, inputs), proposal);
  const { nextArtifacts, nextLockText } = proposal.evidence;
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
  observations.push({
    name,
    projectBinding,
    revision,
    rawDigest,
    snapshotDigest,
    lockDigest: hash(nextLockText),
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
  JSON.stringify({ authorized: false, observations, controls }, null, 2),
);
