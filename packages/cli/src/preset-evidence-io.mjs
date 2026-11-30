import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { platform } from "node:process";
import { TextDecoder } from "node:util";

const maxAncestors = 32;

/** @returns {never} */
function reject() {
  throw new Error("Unverified preset evidence input");
}

/** @param {string} root @param {string} file */
export function projectFile(root, file) {
  return join(root, file);
}

/** @param {string} path */
export async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return false;
    throw error;
  }
}

/** @param {string} root @param {string} path */
function contains(root, path) {
  const fromRoot = relative(root, path);
  return (
    fromRoot === "" ||
    (!isAbsolute(fromRoot) &&
      fromRoot !== ".." &&
      !fromRoot.startsWith(`..${sep}`))
  );
}

/** @param {string} path */
function localAbsolute(path) {
  return (
    isAbsolute(path) &&
    path === resolve(path) &&
    (platform !== "win32" || /^[A-Za-z]:\\[^:]*$/u.test(path))
  );
}

/** @param {string} path */
async function canonicalEntry(path) {
  const entry = await lstat(path);
  if (entry.isSymbolicLink() || (await realpath(path)) !== path) reject();
  return entry;
}

/** @param {{dev: number, ino: number}} a @param {{dev: number, ino: number}} b */
function sameEntry(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

/** @param {string} root @param {string} bundle */
export async function verifyRoots(root, bundle) {
  if (!localAbsolute(root) || !localAbsolute(bundle) || contains(root, bundle))
    reject();
  const initialRoot = await canonicalEntry(root);
  if (!initialRoot.isDirectory()) reject();
  let current = root;
  for (let i = 0; i < maxAncestors; i++) {
    if (contains(current, bundle) && (await exists(join(current, ".git"))))
      reject();
    if (
      current !== root &&
      ((await exists(join(current, "package.json"))) ||
        (await exists(join(current, "pnpm-workspace.yaml"))))
    )
      reject();
    const parent = dirname(current);
    if (parent === current) {
      return async () => {
        const latest = await canonicalEntry(root);
        if (!latest.isDirectory() || !sameEntry(initialRoot, latest)) reject();
      };
    }
    current = parent;
  }
  return reject();
}

/** @param {string} path @param {number} limit */
async function readBytes(path, limit) {
  const before = await canonicalEntry(path);
  if (!before.isFile() || before.nlink !== 1 || before.size > limit) reject();
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const start = await file.stat();
    const opened = await canonicalEntry(path);
    if (
      !start.isFile() ||
      start.nlink !== 1 ||
      start.size > limit ||
      !sameEntry(before, start) ||
      !sameEntry(opened, start)
    )
      reject();
    const bytes = new Uint8Array(start.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(
        bytes,
        length,
        bytes.length - length,
        length,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const end = await file.stat();
    const after = await canonicalEntry(path);
    if (
      length !== start.size ||
      end.size !== start.size ||
      end.nlink !== 1 ||
      after.nlink !== 1 ||
      !sameEntry(start, after) ||
      end.mtimeMs !== start.mtimeMs ||
      end.ctimeMs !== start.ctimeMs
    )
      reject();
    return bytes.subarray(0, length);
  } finally {
    await file.close();
  }
}

/** @param {string} path */
export async function readJsonText(path) {
  const bytes = await readBytes(path, 256 * 1024);
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    bytes,
  );
}

/** @param {string} path */
export async function lockfileDigest(path) {
  return `sha256:${createHash("sha256")
    .update(await readBytes(path, 8 * 1024 * 1024))
    .digest("hex")}`;
}

// Check project-controlled directory names before using them as parents. lstat
// does not follow a leaf link, but it would follow links in the parent path.
/** @param {string} root @param {string} directory */
async function walkDirectories(root, directory) {
  let path = root;
  for (const segment of directory.split("/")) {
    path = join(path, segment);
    if (!(await canonicalEntry(path)).isDirectory()) reject();
  }
  return path;
}

/** @param {string} root @param {"npm" | "pnpm"} manager */
export async function verifyInstallMarkers(root, manager) {
  if (!(await exists(join(root, "node_modules")))) return;
  const modules = await walkDirectories(root, "node_modules");
  const conflicting =
    manager === "npm" ? [".modules.yaml", ".pnpm"] : [".package-lock.json"];
  for (const marker of conflicting) {
    if (await exists(join(modules, marker))) reject();
  }
}

/** @param {string} root @param {string} name @param {string} directory @param {string | null} expectedLink */
export async function verifyLayout(root, name, directory, expectedLink) {
  const direct = join(root, "node_modules", name);
  const canonical = await walkDirectories(root, directory);
  if (expectedLink === null) return;
  await walkDirectories(
    root,
    name.startsWith("@")
      ? `node_modules/${name.split("/")[0]}`
      : "node_modules",
  );
  const matchesLink = async () => {
    const actual = await readlink(direct);
    return (
      actual === expectedLink ||
      (sep !== "/" && actual === expectedLink.replaceAll("/", sep))
    );
  };
  const before = await lstat(direct);
  if (
    !before.isSymbolicLink() ||
    !(await matchesLink()) ||
    (await realpath(direct)) !== canonical
  )
    reject();
  const after = await lstat(direct);
  if (
    !after.isSymbolicLink() ||
    !sameEntry(before, after) ||
    !(await matchesLink())
  )
    reject();
}
