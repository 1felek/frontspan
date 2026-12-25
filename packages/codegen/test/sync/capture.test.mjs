import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { resolveCapture } from "../../src/sync/capture.js";

const hash = (bytes) =>
  "sha256:" + createHash("sha256").update(bytes).digest("hex");
const json = (value) =>
  JSON.stringify(value, (_, child) =>
    child && typeof child === "object" && !Array.isArray(child)
      ? Object.fromEntries(
          Object.keys(child)
            .sort()
            .map((key) => [key, child[key]]),
        )
      : child,
  );
const root = "frontspan.config.json";
const raw = "frontspan/contracts/widgets.swagger.json";
const index = "src/generated/index.ts";
const types = "src/generated/widgets/types.ts";
const max = 256 * 1024;

// Opaque synthetic file bytes: semantic parsing and replay are later gates.
function fixture({
  mode = "types",
  changeLock = () => {},
  lockText = (text) => text,
  rootBytes = "root\r\n",
} = {}) {
  const files = {};
  const blobs = new Map();
  function add(path, contents) {
    const bytes = Buffer.from(contents);
    const digest = hash(bytes);
    files[path] = { size: bytes.length, digest };
    blobs.set(digest, bytes);
    return digest;
  }
  add(root, rootBytes);
  add("frontspan/resources/widgets.json", "resource");
  add("frontspan/endpoints/widgets/read.json", "endpoint");
  const rawDigest = add(raw, "raw\r\n");
  const snapshotDigest = hash("snapshot\n");
  const snapshot =
    "frontspan/contracts/.snapshots/widgets/" +
    snapshotDigest.slice(7) +
    ".json";
  add(snapshot, "snapshot\n");
  const artifacts = {};
  function artifact(path, kind) {
    artifacts[path] = {
      kind,
      digest: add(path, kind),
      owners: [["endpoint", "widgets.read"]],
    };
  }
  artifact(index, "barrel");
  artifact("src/generated/widgets/index.ts", "barrel");
  artifact(types, "types");
  if (mode === "validated-services") {
    artifact("src/generated/widgets/service.ts", "service");
    artifact("src/generated/widgets/schemas.ts", "schemas");
  }
  const lock = {
    lockVersion: 1,
    configSchemaVersion: 1,
    irVersion: 1,
    artifacts,
    toolchain: {
      emitter: "0.0.0",
      formatter: "0.0.0",
      frontspan: "0.0.0",
      parser: "1.5.0",
    },
    generationInputDigest: hash("generation"),
    policyDigest: hash("policy"),
    endpoints: {
      "widgets.read": {
        exposedDigest: hash("exposed"),
        sourceOperationId: JSON.stringify(["widgets", "GET", "/widgets/{id}"]),
      },
    },
    resources: {
      widgets: {
        sourceVersion: "2.0",
        rawDigest,
        snapshotDigest,
        sourceDigest: hash("source"),
      },
    },
  };
  changeLock(lock);
  const lockDigest = add(
    "frontspan/frontspan.lock.json",
    lockText(json(lock) + "\n"),
  );
  const revision = hash("Core revision");
  const capture = { revision, files };
  const entries = [...blobs];
  const scope = { mode, revision, rawDigest, snapshotDigest, lockDigest };
  function args(text = json(capture)) {
    const encoded = Buffer.from(text);
    return [{ ...scope, captureDigest: hash(encoded) }, encoded, entries];
  }
  return { args, capture, files, entries, snapshot };
}

it.each(["types", "validated-services"])(
  "round-trips %s without retaining mutable aliases",
  (mode) => {
    const { args, capture } = fixture({ mode });
    const [scope, encoded, entries] = args();
    const result = resolveCapture(scope, encoded, entries.reverse());
    expect(result.capture).toEqual(capture);
    expect(entries.length).toBe(Object.keys(capture.files).length - 1);
    for (const item of [
      result,
      result.capture,
      result.capture.files,
      ...Object.values(result.capture.files),
    ])
      expect(Object.isFrozen(item)).toBe(true);
    entries.forEach(([, bytes]) => bytes.fill(0));
    encoded.fill(0);
    result.encode().fill(0);
    result.read(root).fill(0);
    expect(Buffer.from(result.encode()).toString()).toBe(json(capture));
    expect(Buffer.from(result.read(root)).toString()).toBe("root\r\n");
    expect(result.read(index)).toEqual(
      result.read("src/generated/widgets/index.ts"),
    );
    for (const path of [
      "__proto__",
      "constructor",
      "./" + root,
      scope.rawDigest,
      [root],
    ])
      expect(result.read(path)).toBeUndefined();
  },
);

it.each([
  "mode",
  "revision",
  "captureDigest",
  "rawDigest",
  "snapshotDigest",
  "lockDigest",
  "extra",
])("binds independent %s", (key) => {
  const [scope, bytes, entries] = fixture().args();
  scope[key] = key === "mode" ? "validated-services" : hash("another");
  expect(resolveCapture(scope, bytes, entries)).toBeUndefined();
  delete scope[key];
  if (key !== "extra")
    expect(resolveCapture(scope, bytes, entries)).toBeUndefined();
});

it("rejects noncanonical or undecodable bytes even with matching digest", () => {
  const { args, capture } = fixture();
  const text = json(capture);
  for (const value of [
    text + "\n",
    "\ufeff" + text,
    JSON.stringify(capture),
    text.replace('"size":6', '"size":6.0'),
    text.replace('"size":6', '"size":6,"size":6'),
    text.replace(root, "frontspan\\u002econfig.json"),
    text.replace('"files":', '"files":{},"files":'),
    Buffer.from([0xff]),
    Buffer.alloc(max + 1),
  ])
    expect(resolveCapture(...args(value))).toBeUndefined();
});

it("requires the exact path set, including the digest-derived snapshot", () => {
  const { args, files, snapshot } = fixture();
  for (const path of Object.keys(files)) {
    const pin = files[path];
    delete files[path];
    expect(resolveCapture(...args())).toBeUndefined();
    files[path] = pin;
  }
  for (const path of [
    "../root",
    "/root",
    "C:\\root",
    "frontspan/./file",
    "Frontspan.config.json",
    "src/generated/widgets/service.ts",
    "constructor",
    snapshot.replace(/\w{64}/u, "0".repeat(64)),
  ]) {
    const other = fixture();
    const original = path.includes(".snapshots") ? snapshot : root;
    other.files[path] = other.files[original];
    expect(resolveCapture(...other.args())).toBeUndefined();
    delete other.files[original];
    expect(resolveCapture(...other.args())).toBeUndefined();
  }
});

it("rejects unknown fields, invalid pins, and conflicting lengths for shared bytes", () => {
  for (const change of [
    (c) => (c.extra = null),
    (c) => (c.files[root].extra = 1),
    (c) => (c.files[root].digest = hash("root").toUpperCase()),
    (c) => c.files[index].size++,
    (c) => (c.files[root] = null),
    (c) => (c.files = []),
  ]) {
    const { capture, args } = fixture();
    change(capture);
    expect(resolveCapture(...args())).toBeUndefined();
  }
  for (const size of [
    0,
    -1,
    1.5,
    "6",
    7,
    max + 1,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    const { files, args } = fixture();
    files[root].size = size;
    expect(resolveCapture(...args())).toBeUndefined();
  }
  expect(
    resolveCapture(...fixture({ rootBytes: Buffer.alloc(max) }).args()),
  ).toBeDefined();
  expect(
    resolveCapture(...fixture({ rootBytes: Buffer.alloc(max + 1) }).args()),
  ).toBeUndefined();
});

it("rejects missing, ambiguous, substituted and corrupt detached bytes", () => {
  for (const change of [
    (e) => e.pop(),
    (e) => e.push(e[0]),
    (e) => (e[1] = e[0]),
    (e) => delete e[1],
    (e) => e[0].push(1),
    (e) => (e[0][0] = root),
    (e) => (e[0][1][0] ^= 1),
    (e) => (e[0][1] = e[1][1]),
    (e) => (e[0][1] = Array.from(e[0][1])),
    (e) => (e[0][1] = new Uint8Array(new SharedArrayBuffer(6))),
    (e) =>
      (e[0][1] = Object.defineProperty(Buffer.alloc(max + 1), "byteLength", {
        value: 6,
      })),
    (e) =>
      Object.defineProperty(e[0], 1, { get: () => Buffer.from("root\r\n") }),
  ]) {
    const { entries, args } = fixture();
    change(entries);
    expect(resolveCapture(...args())).toBeUndefined();
  }
});

it("refuses rehashed noncanonical or out-of-scope locks", () => {
  for (const changeLock of [
    (l) => delete l.artifacts[types],
    (l) => (l.artifacts[types].kind = "service"),
    (l) => (l.artifacts[types].digest = hash("other")),
    (l) => (l.resources.widgets.rawDigest = hash("other")),
    (l) => (l.resources.widgets.snapshotDigest = hash("other")),
    (l) => (l.resources.extra = l.resources.widgets),
    (l) => (l.endpoints["widgets.other"] = l.endpoints["widgets.read"]),
    (l) =>
      (l.endpoints["widgets.read"].sourceOperationId = JSON.stringify([
        "widgets",
        "GET",
        "/other",
      ])),
  ])
    expect(resolveCapture(...fixture({ changeLock }).args())).toBeUndefined();
  expect(
    resolveCapture(...fixture({ lockText: (text) => text.trim() }).args()),
  ).toBeUndefined();
});
