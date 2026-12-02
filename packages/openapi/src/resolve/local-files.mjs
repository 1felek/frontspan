import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { ResolutionError } from "./references.js";

/** @typedef {{readonly id: string, readonly directory: string}} LocalGrant */
/** @typedef {{readonly bytes: Uint8Array, readonly format: "json" | "yaml", readonly rawDigest: `sha256:${string}`}} RawDocument */

export const rootDocumentId = "root";
const noFollow = constants.O_NOFOLLOW;

/** @param {string} path */
function absoluteGrant(path) {
  // Reject ambiguous paths rather than normalizing a dot segment across a symlink.
  if (
    !isAbsolute(path) ||
    !path.isWellFormed() ||
    path.includes("\0") ||
    path.split(/[\\/]/u).some((part) => part === "." || part === "..")
  ) {
    throw new ResolutionError("REF_FORBIDDEN");
  }
}

/** @param {string} path */
function canonicalDirectory(path) {
  absoluteGrant(path);
  const directory = realpathSync.native(path);
  if (!lstatSync(directory).isDirectory())
    throw new ResolutionError("REF_FORBIDDEN");
  return directory;
}

/** @param {string} directory @param {string} file */
function inside(directory, file) {
  const offset = relative(directory, file);
  return (
    offset !== "" &&
    offset !== ".." &&
    !offset.startsWith(`..${sep}`) &&
    !isAbsolute(offset)
  );
}

/** @param {string} file @returns {RawDocument['format']} */
function documentFormat(file) {
  const ext = extname(file).toLowerCase();
  if (ext === ".json") return "json";
  if (ext === ".yaml" || ext === ".yml") return "yaml";
  throw new ResolutionError("REF_DOCUMENT_FORMAT");
}

/**
 * Stable local directories are a caller precondition. Reject rather than follow
 * symlinks in paths chosen by a reference, including in-root links. Do not rely
 * on this sequence to defend against concurrent directory replacement.
 * @param {string} directory @param {string} file
 */
function requireRegularFile(directory, file) {
  if (!inside(directory, file)) throw new ResolutionError("REF_FORBIDDEN");
  const parts = relative(directory, file).split(sep);
  let current = directory;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const st = lstatSync(current);
    if (st.isSymbolicLink()) throw new ResolutionError("REF_FORBIDDEN");
    if (!(index === parts.length - 1 ? st.isFile() : st.isDirectory())) {
      throw new ResolutionError("REF_FORBIDDEN");
    }
  }
}

/** @param {string} directory @param {string} file */
function canonicalFile(directory, file) {
  requireRegularFile(directory, file);
  const canonical = realpathSync.native(file);
  if (!inside(directory, canonical)) throw new ResolutionError("REF_FORBIDDEN");
  return canonical;
}

/** @param {unknown} error */
function redact(error) {
  return error instanceof ResolutionError
    ? error
    : new ResolutionError("REF_UNRESOLVED");
}

/**
 * The root file and named roots are caller grants, not fields read from the contract.
 * @param {string} rootFile
 * @param {readonly LocalGrant[]} allowedRoots
 * @param {{readonly documentBytes:number, readonly totalBytes:number, readonly documents:number}} limits
 */
export function createLocalReader(rootFile, allowedRoots, limits) {
  absoluteGrant(rootFile);
  if (rootFile.endsWith(sep)) throw new ResolutionError("REF_FORBIDDEN");
  try {
    const rootDirectory = canonicalDirectory(dirname(rootFile));
    const entry = canonicalFile(
      rootDirectory,
      join(rootDirectory, basename(rootFile)),
    );
    /** @type {Map<string, string>} */
    const roots = new Map();
    const rootIds = new Set();
    for (const grant of allowedRoots) {
      if (!/^[a-z][a-z0-9-]{0,62}$/u.test(grant.id) || rootIds.has(grant.id)) {
        throw new ResolutionError("REF_FORBIDDEN");
      }
      const directory = canonicalDirectory(grant.directory);
      if (roots.has(directory)) throw new ResolutionError("REF_FORBIDDEN");
      roots.set(directory, grant.id);
      rootIds.add(grant.id);
    }

    /** @param {string} file */
    function mostSpecificGrant(file) {
      return [...roots.keys()]
        .filter((directory) => inside(directory, file))
        .sort((a, b) => b.length - a.length)[0];
    }

    const fileById = new Map([[rootDocumentId, entry]]);
    /** @type {Map<string, RawDocument>} */
    const captures = new Map();
    let remainingBytes = limits.totalBytes;

    /** @param {string} file @param {string} id */
    function capture(file, id) {
      const known = captures.get(id);
      if (known) return known;
      if (captures.size >= limits.documents)
        throw new ResolutionError("REF_LIMIT");
      const format = documentFormat(file);
      // Do not open a symlink or block on a FIFO even if the leaf changed.
      if (
        typeof noFollow !== "number" ||
        typeof constants.O_NONBLOCK !== "number"
      ) {
        throw new ResolutionError("REF_FORBIDDEN");
      }
      const handle = openSync(
        file,
        constants.O_RDONLY | noFollow | constants.O_NONBLOCK,
      );
      try {
        const before = fstatSync(handle);
        if (!before.isFile()) throw new ResolutionError("REF_FORBIDDEN");
        if (before.size > Math.min(remainingBytes, limits.documentBytes)) {
          throw new ResolutionError("REF_LIMIT");
        }
        const bytes = Buffer.allocUnsafe(before.size);
        for (let offset = 0; offset < bytes.length;) {
          const length = readSync(
            handle,
            bytes,
            offset,
            bytes.length - offset,
            null,
          );
          if (!length) throw new ResolutionError("REF_UNRESOLVED");
          offset += length;
        }
        const after = fstatSync(handle);
        if (
          after.size !== before.size ||
          after.mtimeMs !== before.mtimeMs ||
          after.ctimeMs !== before.ctimeMs
        ) {
          throw new ResolutionError("REF_UNRESOLVED");
        }
        remainingBytes -= bytes.length;
        /** @type {RawDocument} */
        const capture = {
          bytes,
          format,
          rawDigest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
        };
        captures.set(id, capture);
        fileById.set(id, file);
        return capture;
      } finally {
        closeSync(handle);
      }
    }

    return {
      readRoot() {
        try {
          return capture(entry, rootDocumentId);
        } catch (error) {
          throw redact(error);
        }
      },
      /** @param {string} fromDocumentId @param {string} relativePath */
      readReference(fromDocumentId, relativePath) {
        try {
          const from = fileById.get(fromDocumentId);
          const parts = relativePath.split("/");
          if (
            !from ||
            !relativePath ||
            !relativePath.isWellFormed() ||
            /[\\:#?%\p{Cc}]/u.test(relativePath) ||
            parts.some((part) => part === "")
          ) {
            throw new ResolutionError("REF_FORBIDDEN");
          }
          const file = resolve(dirname(from), ...parts);
          // Choose the most specific lexical grant before any reference-selected I/O.
          const directory = mostSpecificGrant(file);
          if (!directory) throw new ResolutionError("REF_FORBIDDEN");
          const canonical = canonicalFile(directory, file);
          const canonicalGrant = mostSpecificGrant(canonical);
          if (!canonicalGrant) throw new ResolutionError("REF_FORBIDDEN");
          const documentId =
            canonical === entry
              ? rootDocumentId
              : JSON.stringify([
                  "local",
                  roots.get(canonicalGrant),
                  relative(canonicalGrant, canonical).split(sep).join("/"),
                ]);
          return { documentId, raw: capture(canonical, documentId) };
        } catch (error) {
          throw redact(error);
        }
      },
    };
  } catch (error) {
    throw redact(error);
  }
}
