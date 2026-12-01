import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, realpath } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { platform } from "node:process";
import { readJsonText } from "../preset-evidence-io.mjs";
import { configPath, templateFiles } from "./paths.js";

/** @typedef {import("./paths.js").TemplateFile | typeof configPath} ScaffoldPath */
/** @typedef {{ path: ScaffoldPath, text: string }} Content */
/** @typedef {{ root: string, operation: "init" | "create", files: readonly Content[], inspectRevision: () => Promise<string> }} Request */

const MAX_FILE_BYTES = 256 * 1024;

/** @param {string | Uint8Array} value */
function digest(value) {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

/** @param {unknown} value */
function isDigest(value) {
  return (
    typeof value === "string" && /^sha256:[0-9a-f]{64}(?![\s\S])/u.test(value)
  );
}

/** @param {string} path */
async function stat(path) {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return null;
    throw error;
  }
}

/** @param {NonNullable<Awaited<ReturnType<typeof stat>>>} value */
function identity(value) {
  return `${value.dev}:${value.ino}`;
}

/** @param {string} path @param {string} [expectedIdentity] */
async function directory(path, expectedIdentity) {
  const current = await stat(path);
  if (
    !current?.isDirectory() ||
    (expectedIdentity && identity(current) !== expectedIdentity) ||
    (await realpath(path)) !== path
  )
    throw new Error("Scaffold directory conflict");
  return identity(current);
}

/** @param {string} root @param {string} expectedIdentity */
async function emptyDirectory(root, expectedIdentity) {
  await directory(root, expectedIdentity);
  const dir = await opendir(root, { bufferSize: 1 });
  try {
    if ((await dir.read()) !== null)
      throw new Error("Scaffold target is populated");
    await directory(root, expectedIdentity);
  } finally {
    await dir.close();
  }
}

/** @param {Request} request */
async function inspectCreation({
  root: requestedRoot,
  operation,
  files,
  inspectRevision,
}) {
  // The CLI owns the root selection and supplies approved materialized bytes.
  // This adapter does not resolve artifacts, edit manifests or authorize apply.
  const allowed =
    operation === "create" ? [...templateFiles, configPath] : [configPath];
  if (
    platform === "win32" ||
    !requestedRoot.trim() ||
    !["init", "create"].includes(operation) ||
    files.length === 0 ||
    files.length > allowed.length
  )
    throw new Error("Unsupported scaffold creation");
  const seen = new Set();
  const entries = files.map(({ path, text }) => {
    if (
      !allowed.some((item) => item === path) ||
      seen.has(path) ||
      typeof text !== "string" ||
      !text.isWellFormed() ||
      text.length > MAX_FILE_BYTES
    )
      throw new Error("Invalid scaffold creation content");
    seen.add(path);
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length > MAX_FILE_BYTES)
      throw new Error("Scaffold creation exceeds bounds");
    return { path, bytes, digest: digest(bytes) };
  });
  entries.sort(
    (left, right) => allowed.indexOf(left.path) - allowed.indexOf(right.path),
  );

  const selected = resolve(requestedRoot);
  if (selected === dirname(selected))
    throw new Error("Unsupported scaffold root");
  const parent = await realpath(dirname(selected));
  const parentIdentity = await directory(parent);
  const root = resolve(parent, basename(selected));
  const initial = await stat(root);
  const rootIdentity = initial
    ? await directory(root, identity(initial))
    : null;
  if (operation === "init") {
    if (
      !rootIdentity ||
      (await stat(resolve(root, configPath))) ||
      (await stat(resolve(root, "frontspan")))
    )
      throw new Error("Scaffold config conflict");
  } else if (rootIdentity) {
    await emptyDirectory(root, rootIdentity);
  }
  const revision = await inspectRevision();
  if (!isDigest(revision)) throw new Error("Invalid scaffold revision");
  const summary = entries.map(({ path, digest }) => ({ path, digest }));
  return {
    root,
    parent,
    parentIdentity,
    rootIdentity,
    entries,
    summary,
    operation,
    planDigest: digest(
      JSON.stringify([
        1,
        operation,
        root,
        parentIdentity,
        rootIdentity,
        revision,
        summary,
      ]),
    ),
  };
}

/** @param {Request} request */
export async function previewCreation(request) {
  try {
    const { summary, planDigest } = await inspectCreation(request);
    return /** @type {const} */ ({
      ok: true,
      schemaVersion: 1,
      planDigest,
      files: summary,
    });
  } catch {
    return /** @type {const} */ ({ ok: false, reason: "creation-conflict" });
  }
}

/** @param {Request} request @param {string} approvedDigest */
export async function applyCreation(request, approvedDigest) {
  /** @type {ScaffoldPath[]} */
  const created = [];
  /** @type {ScaffoldPath | null} */
  let incomplete = null;
  let createdTarget = false;
  let mutated = false;
  if (!isDigest(approvedDigest))
    return /** @type {const} */ ({
      ok: false,
      reason: "approval-required",
      created,
      incomplete,
      createdTarget,
    });
  let plan;
  try {
    plan = await inspectCreation(request);
    if (plan.planDigest !== approvedDigest)
      throw new Error("Stale scaffold plan");
    await directory(plan.parent, plan.parentIdentity);
    if (plan.rootIdentity) await directory(plan.root, plan.rootIdentity);
    if (plan.operation === "create" && plan.rootIdentity)
      await emptyDirectory(plan.root, plan.rootIdentity);
  } catch {
    return /** @type {const} */ ({
      ok: false,
      reason: "creation-conflict",
      created,
      incomplete,
      createdTarget,
    });
  }

  try {
    if (!plan.rootIdentity) {
      await mkdir(plan.root, { mode: 0o755 });
      createdTarget = mutated = true;
      plan.rootIdentity = await directory(plan.root);
    }
    const directories = new Map([[plan.root, plan.rootIdentity]]);
    for (const { path, bytes } of plan.entries) {
      let parent = plan.root;
      await directory(plan.parent, plan.parentIdentity);
      await directory(parent, plan.rootIdentity);
      for (const segment of path.split("/").slice(0, -1)) {
        const child = resolve(parent, segment);
        const existing = directories.get(child);
        if (existing) {
          await directory(child, existing);
        } else {
          await mkdir(child, { mode: 0o755 });
          mutated = true;
          directories.set(child, await directory(child));
        }
        parent = child;
      }
      await directory(parent, directories.get(parent));
      const target = resolve(parent, basename(path));
      const file = await open(
        target,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o644,
      );
      incomplete = path;
      mutated = true;
      try {
        await directory(parent, directories.get(parent));
        await file.writeFile(bytes);
        await file.sync();
        await directory(parent, directories.get(parent));
        const current = await stat(target);
        const written = await file.stat({ bigint: true });
        if (
          !current?.isFile() ||
          identity(current) !== identity(written) ||
          current.size !== BigInt(bytes.length) ||
          current.nlink !== 1n
        )
          throw new Error("Created scaffold file changed");
      } finally {
        await file.close();
      }
      created.push(path);
      incomplete = null;
    }
    // Keep the identities acquired by creation, not a fresh baseline for a
    // possibly replaced directory. This verifier never leaves the service.
    const verifyCreatedProject = async () => {
      await directory(plan.parent, plan.parentIdentity);
      if ((await realpath(resolve(request.root))) !== plan.root)
        throw new Error("Created scaffold target changed");
      const expected = new Map(
        [...directories.keys()].map((path) => [path, new Set()]),
      );
      for (const path of directories.keys()) {
        if (path !== plan.root)
          expected.get(dirname(path))?.add(basename(path));
      }
      for (const { path } of plan.entries) {
        const file = resolve(plan.root, path);
        expected.get(dirname(file))?.add(basename(file));
      }
      for (const [path, expectedIdentity] of directories) {
        await directory(path, expectedIdentity);
        const names = expected.get(path);
        const dir = await opendir(path, { bufferSize: 1 });
        try {
          for (let item; (item = await dir.read()) !== null;) {
            if (!names?.delete(item.name))
              throw new Error("Unexpected created scaffold entry");
          }
          if (names?.size) throw new Error("Missing created scaffold entry");
        } finally {
          await dir.close();
        }
      }
      for (const { path, digest: expectedDigest } of plan.entries) {
        if (
          digest(await readJsonText(resolve(plan.root, path))) !==
          expectedDigest
        )
          throw new Error("Created scaffold content changed");
      }
      for (const [path, expectedIdentity] of directories)
        await directory(path, expectedIdentity);
      await directory(plan.parent, plan.parentIdentity);
      return plan.root;
    };
    return /** @type {const} */ ({
      ok: true,
      created,
      createdTarget,
      verifyCreatedProject,
    });
  } catch {
    // Never unlink a possibly changed path. This creation adapter provides no rollback.
    return /** @type {const} */ ({
      ok: false,
      reason: mutated ? "partial-creation" : "creation-conflict",
      created,
      incomplete,
      createdTarget,
    });
  }
}
