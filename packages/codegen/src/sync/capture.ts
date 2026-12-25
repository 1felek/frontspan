import { canonicalJson } from "../plan/canonical.js";
import {
  baselineLockPath,
  parseBaselineLock,
  snapshotPath,
} from "./baseline-lock.js";
import { checkScope, copyBytes, denseArray } from "./capture-input.mjs";
import { byteDigest, snapshotUtf8, utf8Bytes } from "./snapshot-bytes.mjs";

const rawPath = "frontspan/contracts/widgets.swagger.json";
const types = {
  "src/generated/index.ts": "barrel",
  "src/generated/widgets/index.ts": "barrel",
  "src/generated/widgets/types.ts": "types",
};
const validated = {
  ...types,
  "src/generated/widgets/schemas.ts": "schemas",
  "src/generated/widgets/service.ts": "service",
};
// Core's per-file ceiling also bounds the envelope. Even eleven distinct
// maximum-size files fit within the 8 MiB aggregate revision budget.
const maxBytes = 256 * 1024;
const digest = (value: unknown): value is string =>
  typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value);

type FilePin = Readonly<{ size: number; digest: string }>;
export type Capture = Readonly<{
  revision: string;
  files: Readonly<Record<string, FilePin>>;
}>;
type Scope = Readonly<{
  mode: "types" | "validated-services";
  revision: string;
  captureDigest: string;
  rawDigest: string;
  snapshotDigest: string;
  lockDigest: string;
}>;

function requireMatch(condition: unknown): asserts condition {
  if (!condition) throw new TypeError();
}

// Only called on JSON.parse results. Canonical re-encoding additionally
// rejects repeated keys, alternate escapes and noncanonical numbers.
function exact(
  value: unknown,
  keys: string[],
): asserts value is Record<string, unknown> {
  requireMatch(
    value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).length === keys.length &&
      keys.every((key) => Object.hasOwn(value, key)),
  );
}

function decode(bytes: Uint8Array, scope: Scope, artifacts: typeof types) {
  const text = snapshotUtf8(bytes);
  const value: unknown = JSON.parse(text);
  exact(value, ["revision", "files"]);
  const { revision, files } = value;
  const snapshot = snapshotPath("widgets", scope.snapshotDigest);
  requireMatch(digest(revision) && revision === scope.revision && snapshot);
  const paths = [
    "frontspan.config.json",
    "frontspan/resources/widgets.json",
    "frontspan/endpoints/widgets/read.json",
    rawPath,
    snapshot,
    baselineLockPath,
    ...Object.keys(artifacts),
  ];
  exact(files, paths);
  const sizes = new Map<string, number>();
  const pins: Record<string, FilePin> = {};
  for (const path of paths) {
    const pin = files[path];
    exact(pin, ["size", "digest"]);
    const { size, digest: hash } = pin;
    requireMatch(
      typeof size === "number" &&
        Number.isSafeInteger(size) &&
        size > 0 &&
        size <= maxBytes &&
        digest(hash),
    );
    requireMatch(!sizes.has(hash) || sizes.get(hash) === size);
    sizes.set(hash, size);
    pins[path] = Object.freeze({ size, digest: hash });
  }
  const capture: Capture = Object.freeze({
    revision,
    files: Object.freeze(pins),
  });
  requireMatch(
    pins[rawPath].digest === scope.rawDigest &&
      pins[snapshot].digest === scope.snapshotDigest &&
      pins[baselineLockPath].digest === scope.lockDigest &&
      canonicalJson(capture) === text,
  );
  return { capture, sizes };
}

function resolve(sizes: ReadonlyMap<string, number>, entries: unknown) {
  const blobs = new Map<string, Uint8Array>();
  for (const entry of denseArray(entries, sizes.size)) {
    const [hash, input] = denseArray(entry, 2);
    requireMatch(digest(hash) && !blobs.has(hash));
    const size = sizes.get(hash);
    requireMatch(size !== undefined);
    const bytes = copyBytes(input, size);
    requireMatch(bytes.byteLength === size && byteDigest(bytes) === hash);
    blobs.set(hash, bytes);
  }
  return blobs;
}

/** One role at a time. Supply independent scope pins and uncollapsed
 * [digest, bytes] pairs, never a Map that could have hidden duplicates.
 * Integrity only: no config validation, semantic replay or authority. */
export function resolveCapture(
  scope: Scope,
  encoded: Uint8Array,
  entries: readonly (readonly [string, Uint8Array])[],
) {
  try {
    checkScope(scope, [
      "mode",
      "revision",
      "captureDigest",
      "rawDigest",
      "snapshotDigest",
      "lockDigest",
    ]);
    const bytes = copyBytes(encoded, maxBytes);
    requireMatch(byteDigest(bytes) === scope.captureDigest);
    requireMatch(scope.mode === "types" || scope.mode === "validated-services");
    const artifacts = scope.mode === "types" ? types : validated;
    const { capture, sizes } = decode(bytes, scope, artifacts);
    const blobs = resolve(sizes, entries);
    const parsed = parseBaselineLock(
      snapshotUtf8(blobs.get(scope.lockDigest)!),
    );
    requireMatch(parsed.ok && parsed.value.digest === scope.lockDigest);
    const { lock } = parsed.value;
    exact(lock.resources, ["widgets"]);
    exact(lock.endpoints, ["widgets.read"]);
    exact(lock.artifacts, Object.keys(artifacts));
    requireMatch(
      lock.resources.widgets.rawDigest === scope.rawDigest &&
        lock.resources.widgets.snapshotDigest === scope.snapshotDigest &&
        lock.endpoints["widgets.read"].sourceOperationId ===
          JSON.stringify(["widgets", "GET", "/widgets/{id}"]),
    );
    for (const [path, kind] of Object.entries(artifacts)) {
      requireMatch(
        lock.artifacts[path].kind === kind &&
          lock.artifacts[path].digest === capture.files[path].digest,
      );
    }
    return Object.freeze({
      capture,
      encode: () => utf8Bytes(canonicalJson(capture)),
      read: (path: string) =>
        typeof path === "string" && Object.hasOwn(capture.files, path)
          ? blobs.get(capture.files[path].digest)!.slice()
          : undefined,
    });
  } catch {
    return undefined;
  }
}
