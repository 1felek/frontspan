// Interpose only in the disposable child. Exit without running JS cleanup.
import fs from "node:fs/promises";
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
const { open, rename, unlink, mkdir, rmdir, link } = fs;
fs.open = async (path, ...args) => {
  const handle = await open(path, ...args);
  const sync = handle.sync.bind(handle);
  handle.sync = async () => {
    await sync();
    if (path.endsWith(".decision-stage")) stop("decision-stage");
    if (path.endsWith("/project.lock"))
      stop(args[0] & fs.constants.O_APPEND ? "ready" : "journal");
    stop(`sync:${basename(path)}`);
  };
  return handle;
};
fs.rename = async (from, to) => {
  await rename(from, to);
  if (from.endsWith(".decision-stage")) stop("published");
  stop(`renamed:${basename(from)}`);
};
fs.link = async (from, to) => {
  await link(from, to);
  stop(`linked:${basename(from)}`);
};
fs.unlink = async (path) => {
  await unlink(path);
  if (cut === "cleanup-drift" && basename(path) === "0.undo") {
    const home = `${root}/..`;
    const dir = (await fs.readdir(home)).find((name) =>
      name.startsWith(".frontspan-"),
    );
    const receipt = `${home}/${dir}/receipt`;
    await fs.copyFile(receipt, `${receipt}.new`);
    await rename(`${receipt}.new`, receipt);
  }
  stop(`removed:${basename(path)}`);
};
fs.mkdir = async (path, options) => {
  const result = await mkdir(path, options);
  if (path.endsWith(".recover")) {
    stop("guard");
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
const tx = await import(pathToFileURL(modulePath));
if (preview) {
  try {
    await tx.recover(root, preview, true);
  } catch (error) {
    if (cut === "guard-drift" && error.code === "TX_CONFLICT") process.exit(73);
    if (cut === "cleanup-drift" && error.code === "TX_MANUAL") process.exit(73);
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
