import { constants } from "node:fs";
import { lstat, open, opendir, readlink, realpath } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { TextDecoder } from "node:util";

const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_ANCESTORS = 16;
const MAX_ROUTE_ENTRIES = 64;

/** @param {unknown} error */
function isMissing(error) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** @param {string} path */
async function statIfPresent(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
    return undefined;
  }
}

/** @param {{ dev: number, ino: number }} left @param {{ dev: number, ino: number }} right */
function sameEntry(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

/** @param {string} part */
function safeSegment(part) {
  return (
    part !== "" &&
    part !== "." &&
    part !== ".." &&
    !/[/\\:]/u.test(part) &&
    ![...part].some((char) => char.charCodeAt(0) < 32)
  );
}

/** @param {string} selectedRoot */
export async function openInspectionRoot(selectedRoot) {
  if (!selectedRoot.trim()) throw new Error("Missing inspection root");
  const selected = resolve(selectedRoot);
  const initial = await statIfPresent(selected);
  if (initial && !initial.isDirectory())
    throw new Error("Invalid inspection root");
  // An absent leaf is meaningful for create only if its immediate parent exists.
  const root = initial
    ? await realpath(selected)
    : resolve(await realpath(dirname(selected)), basename(selected));
  if (initial && !sameEntry(initial, await lstat(root))) {
    throw new Error("Invalid inspection root");
  }
  if (
    !initial &&
    (!(await lstat(dirname(root))).isDirectory() || (await statIfPresent(root)))
  ) {
    throw new Error("Invalid inspection parent");
  }

  // A bounded, metadata-only ambiguity check, not ancestor project discovery.
  // Never open or parse an ancestor manifest or select a different root.
  async function hasPossibleWorkspaceParent() {
    let path = root;
    for (let i = 0; i < MAX_ANCESTORS; i++) {
      const parent = dirname(path);
      if (parent === path) return false;
      for (const marker of ["package.json", "pnpm-workspace.yaml"]) {
        if (await statIfPresent(resolve(parent, marker))) return true;
      }
      path = parent;
    }
    return dirname(path) !== path;
  }

  /** @param {string} relative @param {boolean} [allowLeafLink] */
  async function entry(relative, allowLeafLink = false) {
    const parts = relative.split("/");
    if (parts.some((part) => !safeSegment(part))) {
      throw new Error("Invalid inspection path");
    }
    let path = root;
    const current = await statIfPresent(root);
    if (!initial && !current) return undefined;
    if (!initial || !current?.isDirectory() || !sameEntry(initial, current)) {
      throw new Error("Inspection root changed");
    }
    for (const [index, part] of parts.entries()) {
      path = resolve(path, part);
      const stat = await statIfPresent(path);
      if (!stat) return undefined;
      if (index < parts.length - 1) {
        if (!stat.isDirectory())
          throw new Error("Invalid inspection directory");
      } else {
        if (
          stat.isSymbolicLink()
            ? !allowLeafLink
            : (await realpath(path)) !== path
        ) {
          throw new Error("Noncanonical inspection entry");
        }
        return { path, stat };
      }
    }
  }

  async function targetKind() {
    if (!initial) return /** @type {const} */ ("absent");
    const dir = await opendir(root, { bufferSize: 1 });
    try {
      const empty = (await dir.read()) === null;
      const after = await lstat(root);
      if (
        !sameEntry(initial, after) ||
        initial.mtimeMs !== after.mtimeMs ||
        initial.ctimeMs !== after.ctimeMs ||
        !after.isDirectory() ||
        (await realpath(root)) !== root
      ) {
        throw new Error("Inspection root changed");
      }
      return empty
        ? /** @type {const} */ ("empty")
        : /** @type {const} */ ("populated");
    } finally {
      await dir.close();
    }
  }

  /** @param {string} path @returns {Promise<"absent" | "file" | "directory" | "unsafe">} */
  async function kind(path) {
    try {
      const item = await entry(path);
      if (!item) return "absent";
      if (item.stat.isFile()) return "file";
      if (item.stat.isDirectory()) return "directory";
    } catch {
      // Caller receives no OS error text or private paths.
    }
    return "unsafe";
  }

  /** @param {string} relative */
  async function mayAliasRoute(relative) {
    try {
      const before = await entry(relative);
      if (!before) return false;
      if (!before.stat.isDirectory()) return true;
      const dir = await opendir(before.path, { bufferSize: 1 });
      try {
        let count = 0;
        for (let item; (item = await dir.read()) !== null;) {
          // Groups, slots, intercepting and dynamic segments require manual
          // review. Do not descend into them or reveal their names.
          if (++count > MAX_ROUTE_ENTRIES || /^(?:\(|\[|@)/u.test(item.name))
            return true;
        }
        const after = await entry(relative);
        return (
          !after ||
          !sameEntry(before.stat, after.stat) ||
          before.stat.mtimeMs !== after.stat.mtimeMs ||
          before.stat.ctimeMs !== after.stat.ctimeMs
        );
      } finally {
        await dir.close();
      }
    } catch {
      return true;
    }
  }

  /** @param {string} relative */
  async function readManifest(relative) {
    const before = await entry(relative);
    if (!before) return undefined;
    if (!before.stat.isFile() || before.stat.size > MAX_MANIFEST_BYTES) {
      throw new Error("Invalid inspection manifest");
    }
    const file = await open(
      before.path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const start = await file.stat();
      const opened = await entry(relative);
      if (
        !start.isFile() ||
        !opened ||
        !sameEntry(start, before.stat) ||
        !sameEntry(start, opened.stat) ||
        start.size > MAX_MANIFEST_BYTES
      ) {
        throw new Error("Inspection manifest changed");
      }
      const buffer = new Uint8Array(start.size + 1);
      let count = 0;
      while (count < buffer.length) {
        const { bytesRead } = await file.read(
          buffer,
          count,
          buffer.length - count,
          count,
        );
        if (!bytesRead) break;
        count += bytesRead;
      }
      const end = await file.stat();
      const after = await entry(relative);
      if (
        !after ||
        !sameEntry(start, after.stat) ||
        count !== start.size ||
        end.size !== start.size ||
        end.mtimeMs !== start.mtimeMs ||
        end.ctimeMs !== start.ctimeMs
      ) {
        throw new Error("Inspection manifest changed");
      }
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        buffer.subarray(0, count),
      );
    } finally {
      await file.close();
    }
  }

  /** @param {string} name @param {boolean} allowPnpmLink */
  async function installedManifest(name, allowPnpmLink) {
    const base = `node_modules/${name}`;
    const item = await entry(base, true);
    if (!item) return undefined;
    if (item.stat.isDirectory()) {
      const manifest = await readManifest(`${base}/package.json`);
      if (manifest !== undefined) return manifest;
    } else if (allowPnpmLink && item.stat.isSymbolicLink()) {
      const link = await readlink(item.path);
      // Accept only pnpm's conventional, project-local store shape. Do not
      // resolve arbitrary package links or follow links inside that store.
      const expectedPrefix = name.startsWith("@") ? "../.pnpm/" : ".pnpm/";
      const expectedSuffix = `/node_modules/${name}`;
      if (link.startsWith(expectedPrefix) && link.endsWith(expectedSuffix)) {
        const capsule = link.slice(
          expectedPrefix.length,
          -expectedSuffix.length,
        );
        if (safeSegment(capsule)) {
          const manifest = await readManifest(
            `node_modules/.pnpm/${capsule}${expectedSuffix}/package.json`,
          );
          const after = await entry(base, true);
          if (
            manifest !== undefined &&
            after?.stat.isSymbolicLink() &&
            sameEntry(item.stat, after.stat) &&
            (await readlink(after.path)) === link
          )
            return manifest;
        }
      }
    }
    throw new Error("Unsupported installed package layout");
  }

  return {
    hasPossibleWorkspaceParent,
    targetKind,
    kind,
    mayAliasRoute,
    readManifest,
    installedManifest,
  };
}
