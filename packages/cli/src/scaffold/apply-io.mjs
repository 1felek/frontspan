import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  rmdir,
  unlink,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { getegid, geteuid } from "node:process";
import {
  exists,
  lockfileDigest,
  readJsonText,
} from "../preset-evidence-io.mjs";

/** @param {string} text */
export function scaffoldDigest(text) {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

/** @param {string} root */
export async function existingScaffoldRoot(root) {
  const selected = resolve(root);
  const before = await lstat(selected, { bigint: true });
  if (!before.isDirectory() || selected === dirname(selected))
    throw new Error("Invalid scaffold root");
  const canonical = await realpath(selected);
  const after = await lstat(canonical, { bigint: true });
  if (
    !after.isDirectory() ||
    after.dev !== before.dev ||
    after.ino !== before.ino
  )
    throw new Error("Scaffold root changed");
  return { canonical, identity: `${after.dev}:${after.ino}` };
}

/** @param {string} root @param {boolean} includeConfig */
export async function captureScaffoldFiles(root, includeConfig) {
  const { canonical, identity } = await existingScaffoldRoot(root);
  const manifest = await readJsonText(join(canonical, "package.json"));
  const config = includeConfig
    ? await readJsonText(join(canonical, "frontspan.config.json"))
    : null;
  const locks = [];
  for (const name of [
    "package-lock.json",
    "npm-shrinkwrap.json",
    "pnpm-lock.yaml",
  ]) {
    const path = join(canonical, name);
    locks.push([
      name,
      (await exists(path)) ? await lockfileDigest(path) : null,
    ]);
  }
  if ((await existingScaffoldRoot(canonical)).identity !== identity)
    throw new Error("Scaffold root changed");
  return {
    canonical,
    identity,
    manifest,
    config,
    locks,
    revision: scaffoldDigest(
      JSON.stringify([
        canonical,
        identity,
        scaffoldDigest(manifest),
        config === null ? null : scaffoldDigest(config),
        locks,
      ]),
    ),
  };
}

/** @param {string} root @param {string} identity @param {string} before @param {string} after */
export async function checkScaffoldManifest(root, identity, before, after) {
  if (!geteuid || !getegid || Buffer.byteLength(after, "utf8") > 256 * 1024)
    throw new Error("Unsupported manifest edit");
  const target = join(root, "package.json");
  const stage = join(root, ".frontspan-manifest-write");
  if (await exists(stage)) throw new Error("Manifest edit already staged");
  const original = await lstat(target, { bigint: true });
  const parent = await lstat(root, { bigint: true });
  const mode = Number(original.mode & 0o777n);
  // Only accept user-owned, singly linked, ordinary manifest files; do
  // not silently drop special permissions or change unrelated metadata.
  if (
    !original.isFile() ||
    original.nlink !== 1n ||
    Number(original.uid) !== geteuid() ||
    original.gid !== parent.gid ||
    Number(original.gid) !== getegid() ||
    (original.mode & 0o200n) === 0n ||
    (original.mode & 0o7111n) !== 0n
  )
    throw new Error("Unsupported manifest file");
  const verify = async () => {
    if (
      (await existingScaffoldRoot(root)).identity !== identity ||
      (await readJsonText(target)) !== before
    )
      throw new Error("Manifest changed");
    const latest = await lstat(target, { bigint: true });
    if (
      latest.dev !== original.dev ||
      latest.ino !== original.ino ||
      latest.mode !== original.mode ||
      latest.ctimeNs !== original.ctimeNs ||
      latest.nlink !== 1n
    )
      throw new Error("Manifest changed");
  };
  await verify();
  return { target, stage, original, mode, verify };
}

/** @param {string} root @param {string} identity @param {string} before @param {string} after @param {() => Promise<void>} revalidate */
export async function replaceScaffoldManifest(
  root,
  identity,
  before,
  after,
  revalidate,
) {
  const { target, stage, original, mode, verify } = await checkScaffoldManifest(
    root,
    identity,
    before,
    after,
  );
  await mkdir(stage, { mode: 0o700 });
  const stagedDirectory = await existingScaffoldRoot(stage);
  const stagedFile = join(stage, "package.json");
  let renamed = false;
  let opened = false;
  try {
    await verify();
    const file = await open(stagedFile, "wx", mode);
    opened = true;
    try {
      await file.writeFile(after, "utf8");
      const { gid } = await file.stat({ bigint: true });
      if (gid !== original.gid) throw new Error("Unsupported manifest group");
      await file.chmod(mode);
      await file.sync();
    } finally {
      await file.close();
    }
    await revalidate();
    await verify();
    if (
      (await existingScaffoldRoot(stage)).identity !== stagedDirectory.identity
    )
      throw new Error("Manifest staging directory changed");
    await rename(stagedFile, target);
    renamed = true;
  } finally {
    // Only remove this invocation's staging artifacts. Never undo a project edit.
    // Failure to clean an empty private staging directory must not hide a rename.
    const current = await existingScaffoldRoot(stage).catch(() => null);
    if (current?.identity === stagedDirectory.identity) {
      if (opened && !renamed) await unlink(stagedFile).catch(() => {});
      await rmdir(stage).catch(() => {});
    }
  }
}
