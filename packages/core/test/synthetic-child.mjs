// Interpose only in the disposable child. Exit without running JS cleanup.
import fs from "node:fs/promises";
import { writeSync } from "node:fs";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const { modulePath, root, cut, approved, subject, preview } = JSON.parse(
  process.argv[2],
);
function stop(label) {
  if (label === cut) process.exit(73);
}
async function barrier(label) {
  if (cut !== label) return;
  const resume = once(process, "message");
  process.send(label);
  await resume;
}
const { open, rename, unlink, mkdir, rmdir, link } = fs;
fs.open = async (path, ...args) => {
  const handle = await open(path, ...args);
  const sync = handle.sync.bind(handle);
  handle.sync = async () => {
    await sync();
    if (path.endsWith("/recovery")) await barrier("active-recovery");
    if (path.endsWith(".ticket")) stop("ticket");
    if (path.endsWith(".decision-stage")) stop("decision-stage");
    if (path.endsWith("/project.lock"))
      stop(args[0] & fs.constants.O_APPEND ? "ready" : "journal");
    stop(`sync:${basename(path)}`);
  };
  return handle;
};
fs.rename = async (from, to) => {
  if (from.endsWith(".ticket")) await barrier("delayed");
  await rename(from, to);
  if (from.endsWith(".ticket")) stop("admitted");
  if (from.endsWith(".decision-stage")) stop("published");
  stop(`renamed:${basename(from)}`);
};
fs.link = async (from, to) => {
  await link(from, to);
  stop(`linked:${basename(from)}`);
};
async function replaceMarker() {
  const marker = `${root}/.cache/frontspan-transactions/.gitignore`;
  await fs.copyFile(marker, `${marker}.new`);
  await rename(`${marker}.new`, marker);
}
fs.unlink = async (path) => {
  await unlink(path);
  if (path.endsWith(".ticket")) stop("removed:ticket");
  if (cut === "cleanup-marker" && basename(path) === "0.undo")
    await replaceMarker();
  if (cut === "cleanup-target" && basename(path) === "0.undo")
    await fs.writeFile(`${root}/src/generated/widgets/types.ts`, "foreign\n");
  if (cut === "cleanup-journal" && basename(path) === "0.undo")
    await fs.appendFile(
      `${root}/.cache/frontspan-transactions/project.lock`,
      "!",
    );
  if (cut === "cleanup-stage" && basename(path) === "0.undo")
    await fs.writeFile(path.replace(/0\.undo$/u, "5.undo"), "foreign\n");
  if (cut === "release-drift" && basename(path) === "decision")
    await fs.writeFile(`${root}/src/generated/widgets/types.ts`, "foreign\n");
  if (cut === "cleanup-drift" && basename(path) === "0.undo") {
    const home = `${root}/..`;
    const dir = (await fs.readdir(home)).find((name) =>
      name.startsWith(".frontspan-"),
    );
    const receipt = `${home}/${dir}/receipt`;
    await fs.copyFile(receipt, `${receipt}.new`);
    await rename(`${receipt}.new`, receipt);
  }
  if (path.endsWith(".recover")) stop("removed:admission");
  stop(`removed:${basename(path)}`);
};
fs.mkdir = async (path, options) => {
  const result = await mkdir(path, options);
  if (path.endsWith(".recover")) {
    await barrier("legacy-recovery");
    stop("guard");
    if (cut === "guard-marker") await replaceMarker();
    if (cut === "guard-workspace")
      await rmdir(path.replace(/\.recover$/u, ".runtime-transition"));
    if (cut === "guard-drift")
      await fs.writeFile(`${root}/src/generated/widgets/types.ts`, "foreign\n");
  }
  if (path.endsWith(".runtime-transition")) stop("workspace");
  return result;
};
fs.rmdir = async (path) => {
  await rmdir(path);
  if (path.endsWith(".runtime-transition")) stop("cleaned");
  if (path.endsWith(".recover")) stop("released-guard");
};
syncBuiltinESMExports();
// Obtain real dead-owner legacy journals and hold their actual recovery guard.
if (cut === "legacy-apply" || cut === "legacy-recovery") {
  const config = await import("../src/config-transaction.mjs");
  const sync = await import("../src/sync-journal.mjs");
  const { kind, files } = preview;
  let r = preview.receipt;
  const crash = () => {
    writeSync(1, JSON.stringify(r));
    process.exit(73);
  };
  if (cut === "legacy-apply") {
    if (kind === "config") {
      const changes = [
        { file: "frontspan.config.json", before: "{}\n", after: "{ }\n" },
      ];
      r = await config.prepareTransaction(root, changes);
      await config.applyTransaction(root, r, changes, crash);
    } else if (kind === "sync") {
      const file = "frontspan/frontspan.lock.json";
      r = await sync.prepareSyncTransaction(
        root,
        [{ file, beforeDigest: config.hash(files[file]), after: files[file] }],
        crash,
      );
      await sync.applySyncTransaction(root, r);
    } else {
      const ordered = [
        ...Object.keys(files)
          .filter((p) => p.endsWith(".ts"))
          .sort(),
        "frontspan/frontspan.lock.json",
      ];
      const { projectBinding } = await sync.observeFirstGenerationWriter(root);
      const parents = await sync.observeFirstGenerationTargets(
        root,
        projectBinding,
        "src/generated",
        ordered,
        0,
      );
      r = await sync.prepareFirstGenerationTransaction(
        root,
        ordered.map((file) => ({
          file,
          beforeDigest: null,
          after: files[file],
        })),
        crash,
        () => true,
        () => true,
        { projectBinding, parents, planDigest: config.hash("first") },
      );
      await sync.applyFirstGenerationTransaction(root, r);
    }
  }
  const [inspect, recover] =
    kind === "config"
      ? [config.previewTransactionRecovery, config.recoverTransaction]
      : kind === "sync"
        ? [sync.previewSyncTransactionRecovery, sync.recoverSyncTransaction]
        : [
            sync.previewFirstGenerationTransactionRecovery,
            sync.recoverFirstGenerationTransaction,
          ];
  await recover(root, r, (await inspect(root, r)).stateDigest);
  process.exit(0);
}
const tx = await import(pathToFileURL(modulePath));
if (preview) {
  try {
    await tx.recover(root, preview, true);
    if (cut === "active-recovery") process.exit(0);
  } catch (error) {
    if (cut === "delayed" && error.code === "TX_BUSY") process.exit(73);
    if (cut.startsWith("guard-") && error.code === "TX_CONFLICT")
      process.exit(73);
    if (
      (cut.startsWith("cleanup-") || cut === "release-drift") &&
      error.code === "TX_MANUAL"
    )
      process.exit(73);
    throw error;
  }
} else
  await tx.apply(
    root,
    ({ phase }) => {
      stop(phase);
      return { subject, accepted: true, approval: approved };
    },
    approved,
    true,
  );
throw new Error("Missing interruption point");
