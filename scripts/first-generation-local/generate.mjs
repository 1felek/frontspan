import { isAbsolute, join } from "node:path";
import { realpath } from "node:fs/promises";
import process from "node:process";
import { createInterface } from "node:readline";
import { Buffer } from "node:buffer";
import {
  applyFirstGenerationWithAbort,
  isVerifiedFirstGenerationAbort,
  prepareFirstGeneration,
  previewFirstGeneration,
  previewFirstGenerationRecovery,
  recoverFirstGeneration,
} from "./core/first-generation-api.js";
import { captureFirstGenerationConfig } from "./core/config-plan.js";
import { parseStrictJson } from "./core/strict-json.js";
import {
  captureFirstGenerationInput,
  observeFirstGenerationTargets,
  observeFirstGenerationWriter,
} from "./core/sync-journal.mjs";
import { outputNormalizationVersion } from "./codegen/artifacts/index.js";
import {
  baselineLockPath,
  snapshotPath,
} from "./codegen/sync/baseline-lock.js";
import {
  prepareFirstGeneration as replayFirstGeneration,
  projectFirstGenerationSnapshot,
} from "./codegen/sync/first-generation.js";
import { byteDigest } from "./codegen/sync/snapshot-bytes.mjs";
import {
  checkOfflineSync,
  offlineReplayPins,
} from "./codegen/sync/workflow.js";
import { captureSelectedSwagger } from "./producer.mjs";
import { recoverySlot } from "./local-custody.mjs";

const options = Object.freeze({ evidence: Object.freeze([]) });
const toolchain = Object.freeze({
  frontspan: "0.0.0",
  // Matches the bundled jsonschema pin; installed-producer/package.py enforces it.
  parser: "1.5.0",
  emitter: "0.0.0",
  formatter: outputNormalizationVersion,
});
const generatedRoot = "src/generated";
const maxBytes = 256 * 1024;
const out = (line) => process.stdout.write(`${line}\n`);
const err = (line) => process.stderr.write(`${line}\n`);
const refusal = (code) => {
  err(`Local generation refused: ${code}.`);
  return 2;
};

function scope(config, effective, endpointId) {
  const endpoint = config.endpoints[0]?.value;
  const resource = config.resources[0]?.value;
  if (
    config.endpoints.length !== 1 ||
    config.resources.length !== 1 ||
    config.root.value.modules?.codegen !== true ||
    config.root.value.presets?.length ||
    effective.profile !== null ||
    config.paths.generated !== generatedRoot ||
    endpoint?.id !== endpointId ||
    endpoint.execution.mode !== "types-only" ||
    resource?.id !== endpoint.resourceId ||
    resource.contract.kind !== "file" ||
    !resource.contract.path.startsWith("frontspan/contracts/") ||
    resource.contract.path.startsWith("frontspan/contracts/.snapshots/")
  )
    throw new Error("LOCAL_SCOPE");
  const paths = [
    `${generatedRoot}/index.ts`,
    `${generatedRoot}/${endpoint.domain}/index.ts`,
    `${generatedRoot}/${endpoint.domain}/types.ts`,
  ].sort();
  return {
    endpoint,
    rawPath: resource.contract.path,
    files: [...paths, baselineLockPath],
  };
}

function settings(config, effective) {
  return {
    ...offlineReplayPins(config, effective, options),
    generatedRoot,
    toolchain,
    profile: { mode: "types" },
  };
}

function importSelection(
  root,
  { endpoint, rawPath },
  rawDigest,
  replaySettings,
) {
  const captured = captureSelectedSwagger({
    rootFile: join(root, rawPath),
    rawDigest,
    selection: {
      ...endpoint,
      query: endpoint.query ?? { kind: "none" },
      policyRef: endpoint.id,
    },
  });
  if (!captured.ok) return { ok: false, code: captured.diagnostics[0].code };
  const { catalog, operationFindings, ir, basePath } = captured.value;
  return {
    ok: true,
    input: {
      resourceId: endpoint.resourceId,
      endpoint,
      catalog,
      operationFindings,
      selectedIR: ir,
      basePath,
      contractPath: rawPath,
      rawDigest,
      settings: replaySettings,
    },
  };
}

function sameState(a, b) {
  return (
    a.stateDigest === b.stateDigest && a.projectBinding === b.projectBinding
  );
}

const terminal = () =>
  process.stdin.isTTY === true && process.stdout.isTTY === true;

async function confirm(message) {
  if (!terminal()) return false;
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });
  try {
    return await new Promise((resolve) => {
      rl.once("close", () => resolve(false));
      rl.once("SIGINT", () => resolve(false));
      rl.question(`${message} Type yes to continue: `, (answer) =>
        resolve(answer === "yes"),
      );
    });
  } finally {
    rl.close();
  }
}

async function check(root, endpointId) {
  const before = await observeFirstGenerationWriter(root);
  const current = await captureFirstGenerationConfig(
    root,
    options,
    "authored-only",
  );
  const selected = scope(current.config, current.effective, endpointId);
  const targets = () =>
    observeFirstGenerationTargets(
      root,
      before.projectBinding,
      generatedRoot,
      selected.files,
      selected.files.length,
    );
  await targets();
  const read = (path) =>
    captureFirstGenerationInput(root, before.projectBinding, path);
  const lock = await read(baselineLockPath);
  const { resources } = parseStrictJson(lock.bytes.toString("utf8"));
  const resourceId = selected.endpoint.resourceId;
  if (
    Object.keys(resources).length !== 1 ||
    !Object.hasOwn(resources, resourceId)
  )
    return refusal("invalid-local-baseline");
  const pin = resources[resourceId];
  const path = snapshotPath(resourceId, pin.snapshotDigest);
  if (!path || (await read(selected.rawPath)).digest !== pin.rawDigest)
    return refusal("local-source-drift");
  const snapshot = await read(path);
  if (snapshot.digest !== pin.snapshotDigest)
    return refusal("local-snapshot-drift");
  const checked = await checkOfflineSync({
    root,
    options,
    expectedSelection: selected.endpoint,
    captureBaseline: () => ({
      lockBytes: lock.bytes,
      snapshots: new Map([[resourceId, snapshot.bytes]]),
      settings: settings(current.config, current.effective),
    }),
  });
  if (!checked.ok) return refusal(checked.reason);
  await targets();
  const after = await captureFirstGenerationConfig(
    root,
    options,
    "authored-only",
  );
  if (
    current.authoredRevision !== after.authoredRevision ||
    (await read(selected.rawPath)).digest !== pin.rawDigest ||
    !sameState(before, await observeFirstGenerationWriter(root))
  )
    return refusal("stale");
  out("Local consistency check: clean (not organizational acceptance).");
  return 0;
}

async function recover(root, endpointId) {
  const slot = await recoverySlot(root, false);
  const record = await slot.read();
  if (record?.endpointId !== endpointId)
    return refusal("no-matching-local-receipt");
  const preview = await previewFirstGenerationRecovery(root, record.receipt);
  if (!preview.ok) return refusal(preview.code);
  if (
    !(await confirm(
      `Recovery for ${JSON.stringify(root)} (${endpointId}): ${preview.action}.`,
    ))
  )
    return refusal("not-approved");
  const result = await recoverFirstGeneration(
    root,
    record.receipt,
    preview.stateDigest,
  );
  if (!result.ok) return refusal(result.code);
  if (!(await release(slot, record, `Recovery ${result.action} completed`)))
    return 2;
  out(`Local recovery completed: ${result.action}.`);
  return 0;
}

async function release(slot, record, outcome) {
  try {
    await slot.release(record);
    return true;
  } catch {
    err(
      `${outcome}; private recovery custody cleanup incomplete. Do not retry apply; inspect locally.`,
    );
    return false;
  }
}

async function plan(root, endpointId, mode) {
  const initial = await observeFirstGenerationWriter(root);
  const current = await captureFirstGenerationConfig(root, options, "absent");
  const selected = scope(current.config, current.effective, endpointId);
  const read = (path) =>
    captureFirstGenerationInput(root, initial.projectBinding, path);
  await observeFirstGenerationTargets(
    root,
    initial.projectBinding,
    generatedRoot,
    selected.files,
    0,
  );
  const raw = await read(selected.rawPath);
  const replaySettings = settings(current.config, current.effective);
  const captured = importSelection(root, selected, raw.digest, replaySettings);
  if (!captured.ok) return refusal(captured.code);
  const projection = projectFirstGenerationSnapshot(captured.input);
  if (!projection.ok) return refusal(projection.diagnostics[0].code);
  if (projection.value.byteLength > maxBytes)
    return refusal("snapshot-too-large");
  const snapshotDigest = byteDigest(projection.value);
  const path = snapshotPath(selected.endpoint.resourceId, snapshotDigest);
  const proposal = replayFirstGeneration({
    ...captured.input,
    snapshotDigest,
    snapshotBytes: projection.value,
  });
  if (!proposal.ok) return refusal(proposal.diagnostics[0].code);
  if (mode === "snapshot") {
    const latest = await captureFirstGenerationConfig(root, options, "absent");
    if (
      latest.revision !== current.revision ||
      (await read(selected.rawPath)).digest !== raw.digest ||
      !sameState(initial, await observeFirstGenerationWriter(root))
    )
      return refusal("stale");
    err(`Stage canonical snapshot at ${path}`);
    process.stdout.write(projection.value);
    return 0;
  }
  try {
    if ((await read(path)).digest !== snapshotDigest)
      return refusal("snapshot-pin-mismatch");
  } catch {
    return refusal("snapshot-not-readable; use --snapshot and stage its bytes");
  }

  const grant = Object.freeze({
    authorityDigest: byteDigest(
      Buffer.from(
        JSON.stringify([
          "frontspan.standalone-local-consent.v1",
          initial.projectBinding,
        ]),
      ),
    ),
    baseConfigRevision: current.revision,
    endpointId,
    rawDigest: raw.digest,
    snapshotDigest,
  });
  let approved = null;
  let custody = null;
  const verify = async (request) => {
    if (
      request.root !== root ||
      request.projectBinding !== initial.projectBinding ||
      request.approvedPlanDigest !== approved
    )
      return null;
    if (request.phase === "apply") {
      if (!approved || !custody) return null;
      await custody.slot.claim(custody.record);
    }
    return grant;
  };
  const recapture = (pin, inputs) => {
    const live = scope(inputs.config, inputs.effective, endpointId);
    if (
      live.rawPath !== inputs.rawPath ||
      inputs.generatedRoot !== generatedRoot
    )
      throw new Error();
    const fresh = importSelection(
      root,
      live,
      pin.rawDigest,
      settings(inputs.config, inputs.effective),
    );
    if (!fresh.ok) throw new Error();
    const replay = replayFirstGeneration({
      ...fresh.input,
      snapshotDigest: pin.snapshotDigest,
      snapshotBytes: inputs.snapshotBytes,
    });
    if (!replay.ok) throw new Error();
    return {
      configDigest: fresh.input.settings.configDigest,
      nextLockText: replay.value.lockText,
      nextArtifacts: Object.fromEntries(
        replay.value.artifacts.map(({ path, content }) => [path, content]),
      ),
    };
  };
  const preview = await previewFirstGeneration(
    root,
    options,
    verify,
    recapture,
  );
  if (!preview.ok) return refusal(preview.code);
  out(`Local types-only plan ${preview.planDigest}`);
  out(`Checkout: ${JSON.stringify(root)}`);
  out(`Authored configuration revision: ${current.revision}`);
  out(
    `Authored selection: ${JSON.stringify([endpointId, selected.endpoint.resourceId, selected.endpoint.source.method, selected.endpoint.source.path])}`,
  );
  out(`Contract: ${JSON.stringify(selected.rawPath)} (${raw.digest})`);
  out(`Staged snapshot: ${path} (${snapshotDigest})`);
  for (const artifact of proposal.value.artifacts)
    out(`Create ${artifact.path} (${artifact.digest})`);
  out(`Create ${baselineLockPath} last (${proposal.value.lockDigest})`);
  if (mode === "preview") return 0;
  if (!(await confirm("Apply this exact local plan?")))
    return refusal("not-approved");

  approved = preview.planDigest;
  const prepared = await prepareFirstGeneration(
    root,
    options,
    approved,
    verify,
    recapture,
  );
  if (!prepared.ok) return refusal(prepared.code);
  try {
    const slot = await recoverySlot(root, true);
    const record = { endpointId, receipt: prepared.receipt };
    await slot.retain(record);
    custody = { slot, record };
  } catch {
    return refusal("private-recovery-custody-unavailable");
  }
  const result = await applyFirstGenerationWithAbort(root, prepared.receipt);
  if (result.ok && result.status === "applied") {
    if (
      !(await release(
        custody.slot,
        custody.record,
        "Local generation committed",
      ))
    )
      return 2;
    out("Local generation applied.");
    return 0;
  }
  if (!result.ok && isVerifiedFirstGenerationAbort(result, prepared.receipt)) {
    if (
      await release(
        custody.slot,
        custody.record,
        "Core verified a pre-staging abort",
      )
    )
      err(
        "Core verified a pre-staging abort; private custody cleared. Review a fresh plan before retrying.",
      );
    return refusal(result.code);
  }
  if (result.ok)
    out("Local generation committed; cleanup required. Do not retry apply.");
  err(
    "Private recovery custody retained. Use --recover, not --apply, for pending recovery.",
  );
  return result.ok ? 2 : refusal(result.code);
}

export async function runGenerate({ root, endpoint, mode }) {
  try {
    if (
      process.platform !== "darwin" ||
      !process.getuid?.() ||
      process.getuid() !== process.geteuid() ||
      process.getgid() !== process.getegid()
    )
      return refusal("reviewed-macos-host-and-non-elevated-user-required");
    if (!isAbsolute(root) || (await realpath(root)) !== root)
      return refusal("physical-checkout-required");
    if ((mode === "apply" || mode === "recover") && !terminal())
      return refusal("interactive-terminal-required");
    if (mode === "recover") return await recover(root, endpoint);
    if (mode === "check") return await check(root, endpoint);
    return await plan(root, endpoint, mode);
  } catch (error) {
    return refusal(
      error?.message === "LOCAL_SCOPE"
        ? "authored-types-only-selection-required"
        : "local-state-unavailable",
    );
  }
}
