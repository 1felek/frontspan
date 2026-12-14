import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import process from "node:process";

const maxFileBytes = 256 * 1024;
const maxEntries = 1024;
const fold = (name) =>
  name.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
const identity = (a, b) =>
  a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
const stable = (a, b) =>
  identity(a, b) && a.ctimeNs === b.ctimeNs && a.size === b.size;
const stat = (file) => lstat(file, { bigint: true });

/** @typedef {{ kind: "file", bytes: Uint8Array } | { kind: "absent" | "blocked" }} Observation */
/** Bounded, read-only preview/check observations. Only the Core writer can admit a mutation.
 * @param {string} projectRoot
 */
export async function openSyncObservation(projectRoot) {
  if (typeof projectRoot !== "string" || !projectRoot.trim())
    throw new Error("An explicit project root is required");
  const requested = resolve(projectRoot);
  const before = await stat(requested);
  if (!before.isDirectory() || typeof process.geteuid !== "function")
    throw new Error("Unsupported project root");
  /** @type {string} */
  const root = await realpath(requested);
  if (!identity(before, await stat(root)))
    throw new Error("Changed project root");

  async function rootStat() {
    const observed = await stat(root);
    if (
      !observed.isDirectory() ||
      !identity(before, observed) ||
      (await realpath(root)) !== root
    )
      throw new Error("Changed project root");
    return observed;
  }

  /** @param {string} path */
  async function walk(path) {
    const parts = path.split("/");
    if (
      path.length > 1024 ||
      !path.isWellFormed() ||
      /[\\:<>"|?*\p{Cc}]/u.test(path) ||
      parts.some(
        (part) => !part || part === "." || part === ".." || part.length > 255,
      )
    )
      throw new Error("Unsafe observation path");
    let absolute = root,
      parent = await rootStat();
    for (const [i, part] of parts.entries()) {
      let count = 0,
        exact = false;
      for await (const entry of await opendir(absolute)) {
        if (++count > maxEntries) throw new Error("Directory limit");
        if (fold(entry.name) === fold(part)) {
          if (entry.name !== part) throw new Error("Path alias");
          exact = true;
        }
      }
      if (!stable(parent, await stat(absolute)))
        throw new Error("Changed parent");
      if (!exact) return i === parts.length - 1 ? undefined : null;
      absolute = join(absolute, part);
      parent = await stat(absolute);
      if (
        parent.dev !== before.dev ||
        parent.isSymbolicLink() ||
        (i < parts.length - 1 && !parent.isDirectory())
      )
        throw new Error("Unsafe project entry");
    }
    if ((await realpath(absolute)) !== absolute)
      throw new Error("Noncanonical project entry");
    return { absolute, stat: parent };
  }

  return {
    root,
    async sameProject() {
      await rootStat();
    },
    /** @param {string} path @returns {Promise<Observation>} */
    async observe(path) {
      try {
        const target = await walk(path);
        if (target === undefined) return { kind: "absent" };
        const info = target?.stat;
        if (
          !info?.isFile() ||
          info.nlink !== 1n ||
          info.uid !== BigInt(process.geteuid()) ||
          (info.mode & 0o7111n) !== 0n ||
          (info.mode & 0o600n) !== 0o600n ||
          info.size > BigInt(maxFileBytes)
        )
          return { kind: "blocked" };
        const file = await open(
          target.absolute,
          constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
        );
        try {
          if (!stable(info, await file.stat({ bigint: true })))
            return { kind: "blocked" };
          const bytes = new Uint8Array(Number(info.size));
          for (let pos = 0; pos < bytes.length;) {
            const result = await file.read(bytes, pos, bytes.length - pos, pos);
            if (!result.bytesRead) return { kind: "blocked" };
            pos += result.bytesRead;
          }
          const end = await walk(path);
          if (
            !end ||
            !stable(info, end.stat) ||
            !stable(info, await file.stat({ bigint: true }))
          )
            return { kind: "blocked" };
          return { kind: "file", bytes };
        } finally {
          await file.close();
        }
      } catch {
        return { kind: "blocked" };
      }
    },
  };
}
