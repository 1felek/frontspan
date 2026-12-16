#!/usr/bin/env node
import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  applyFirstGeneration,
  observeFirstGenerationState,
  prepareFirstGeneration,
  previewFirstGeneration,
} from "./core/first-generation-api.js";
import { checkOfflineSync } from "./codegen/sync/workflow.js";
import {
  endpointId,
  options,
  pilotSelection,
  recapture,
  toolchain,
} from "./recapture.mjs";
import { retainReceipt } from "./receipt.mjs";

const failed = (code) => ({ ok: false, code });
const sha = /^sha256:[0-9a-f]{64}$/u;
const id = "--endpoint widgets.read";
const help = `Private pilot only. No authority is supplied by this executable.
  frontspan-pilot generate --cwd <canonical-root> ${id}
  frontspan-pilot generate --cwd <canonical-root> ${id} --apply --approve <original-plan-digest> --receipt-file <absolute-file>
  frontspan-pilot generate --cwd <canonical-root> ${id} --check`;

function parse([command, ...args]) {
  if (command !== "generate") throw new Error();
  const { values, tokens } = parseArgs({
    args,
    options: {
      cwd: { type: "string" },
      endpoint: { type: "string" },
      apply: { type: "boolean" },
      approve: { type: "string" },
      "receipt-file": { type: "string" },
      check: { type: "boolean" },
    },
    tokens: true,
  });
  const {
    cwd,
    endpoint,
    apply,
    approve,
    "receipt-file": receipt,
    check,
  } = values;
  if (
    new Set(tokens.map(({ name }) => name)).size !== tokens.length ||
    !cwd ||
    !isAbsolute(cwd) ||
    resolve(cwd) !== cwd ||
    endpoint !== endpointId ||
    (apply &&
      (check ||
        !sha.test(approve ?? "") ||
        !receipt ||
        !isAbsolute(receipt))) ||
    (!apply && (approve !== undefined || receipt !== undefined))
  )
    throw new Error();
  return { root: cwd, apply, approve, receipt, check };
}

async function checkBaseline(root, captureBaseline) {
  const before = await observeFirstGenerationState(root);
  if (!before.ok) return before;
  if (!captureBaseline) return failed("baseline-authority-unavailable");
  let unavailable = false;
  const checked = await checkOfflineSync({
    root,
    options,
    expectedSelection: pilotSelection,
    async captureBaseline() {
      const accepted = await captureBaseline({ root, endpointId });
      if (!accepted) {
        unavailable = true;
        throw new Error();
      }
      if (
        accepted.settings.profile.mode !== "types" ||
        accepted.settings.generatedRoot !== "src/generated" ||
        !Object.entries(toolchain).every(
          ([key, value]) => accepted.settings.toolchain[key] === value,
        )
      )
        throw new Error();
      return accepted;
    },
  });
  const after = await observeFirstGenerationState(root);
  if (!after.ok) return after;
  if (before.stateDigest !== after.stateDigest) return failed("stale");
  if (unavailable) return failed("baseline-authority-unavailable");
  return checked;
}

// Only a separately verified, trusted launcher outside the checkout may bind
// custody. No argv/env option, project file, or self-issued grant loads it.
export async function runPilot(args, custody) {
  let request;
  try {
    request = parse(args);
  } catch {
    return failed("PILOT_USAGE");
  }
  const { root, apply, approve, receipt, check } = request;
  try {
    if ((await realpath(root)) !== root) return failed("PILOT_ROOT");
    if (check) return await checkBaseline(root, custody?.captureBaseline);
    if (!custody?.verifyAuthority)
      return failed("first-generation-authority-unavailable");
    const verify = async (state) => {
      const grant = await custody.verifyAuthority(state);
      return grant?.endpointId === endpointId ? grant : null;
    };
    if (!apply)
      return await previewFirstGeneration(root, options, verify, recapture);

    const prepared = await prepareFirstGeneration(
      root,
      options,
      approve,
      verify,
      recapture,
    );
    if (!prepared.ok) return prepared;
    try {
      await retainReceipt(
        root,
        custody.receiptDirectory,
        receipt,
        prepared.receipt,
      );
    } catch {
      return failed("PILOT_RECEIPT_NOT_RETAINED");
    }
    return await applyFirstGeneration(root, prepared.receipt);
  } catch {
    return failed("PILOT_REFUSED");
  }
}

if (
  process.argv[1] &&
  (await realpath(process.argv[1])) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write(`${help}\n`);
  } else {
    const result = await runPilot(args);
    process[result.ok ? "stdout" : "stderr"].write(
      `${JSON.stringify(result)}\n`,
    );
    process.exitCode = result.ok ? 0 : 2;
  }
}
