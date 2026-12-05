import { describe, expect, it } from "vitest";
import {
  artifactPin,
  parseBaselineLock,
  snapshotPath,
  withinGeneratedRoot,
} from "../../src/sync/baseline-lock.js";

const d = `sha256:${"f".repeat(64)}`;
const path = "src/generated/catalog/types.ts";
// Fixed independently ordered JSON. The production canonicalizer is not the oracle.
const bytes =
  `{"artifacts":{"${path}":{"digest":"${d}","kind":"types","owners":[["endpoint","catalog.read"],["schema","item"]]}},` +
  `"configSchemaVersion":1,"endpoints":{"catalog.read":{"exposedDigest":"${d}","sourceOperationId":"[\\"catalog\\",\\"GET\\",\\"/items/{id}\\"]"}},` +
  `"generationInputDigest":"${d}","irVersion":1,"lockVersion":1,"policyDigest":"${d}",` +
  `"resources":{"catalog":{"rawDigest":"${d}","snapshotDigest":"${d}","sourceDigest":"${d}","sourceVersion":"2.0"}},` +
  `"toolchain":{"emitter":"0.0.0","formatter":"3.10.1","frontspan":"0.0.0","parser":"1.18.1"}}\n`;

describe("private baseline lock", () => {
  it("accepts exact canonical v1 text and returns the pinned artifact metadata", () => {
    const result = parseBaselineLock(bytes);
    expect(result).toEqual(parseBaselineLock(bytes));
    expect(result).toMatchObject({
      ok: true,
      value: {
        digest:
          "sha256:a115a7dd7b6070cd4ac26f9c21302d72d582d1276dbbe03a191da8849a498d09",
        lock: {
          resources: { catalog: { snapshotDigest: d } },
          artifacts: {
            [path]: {
              digest: d,
              owners: [
                ["endpoint", "catalog.read"],
                ["schema", "item"],
              ],
            },
          },
        },
      },
      diagnostics: [],
    });
  });

  it("round-trips long canonical operation IDs within the file budget", () => {
    expect(
      parseBaselineLock(
        bytes.replace("/items/{id}", `/items/${"x".repeat(4000)}`),
      ).ok,
    ).toBe(true);
  });

  it.each(["constructor", "prototype", "con", "com1"])(
    "refuses Core-incompatible resource %s",
    (id) => {
      const candidate = bytes
        .replace('"resources":{"catalog":', `"resources":{"${id}":`)
        .replace('\\"catalog\\",', `\\"${id}\\",`);
      expect(parseBaselineLock(candidate).ok).toBe(false);
      expect(snapshotPath(id, d)).toBeUndefined();
    },
  );

  it.each(["lockVersion", "irVersion", "configSchemaVersion"])(
    "refuses unknown %s",
    (key) => {
      expect(
        parseBaselineLock(bytes.replace(`"${key}":1`, `"${key}":2`)),
      ).toMatchObject({
        ok: false,
        diagnostics: [{ code: "SYNC_LOCK_VERSION" }],
      });
    },
  );

  it.each([
    [
      "duplicate property",
      '"lockVersion":1',
      '"lockVersion":1,"lockVersion":1',
    ],
    [
      "unknown field",
      '"lockVersion":1',
      '"leak":"SYNTHETIC_SECRET","lockVersion":1',
    ],
    ["incomplete pin", `,"sourceDigest":"${d}"`, ""],
    ["noncanonical escape", '"artifacts"', '"\\u0061rtifacts"'],
    ["uppercase digest", d, d.toUpperCase()],
    ["noninteger spelling", '"lockVersion":1', '"lockVersion":1.0'],
    [
      "unknown source dialect",
      '"sourceVersion":"2.0"',
      '"sourceVersion":"3.0.3"',
    ],
    ["noncanonical operation ID", "/items/{id}", "//fixtures.invalid/secret"],
    ["missing resource target", '\\"catalog\\",', '\\"missing\\",'],
    [
      "missing endpoint owner",
      '["endpoint","catalog.read"]',
      '["endpoint","catalog.other"]',
    ],
    [
      "owner reorder",
      '["endpoint","catalog.read"],["schema","item"]',
      '["schema","item"],["endpoint","catalog.read"]',
    ],
    ["duplicate owner", '["schema","item"]', '["endpoint","catalog.read"]'],
    ["unknown kind", '"kind":"types"', '"kind":"other"'],
    ["path traversal", path, "../catalog/types.ts"],
    ["protected path", path, "frontspan/contracts/catalog/types.ts"],
    [
      "case alias",
      `"${path}":{`,
      `"src/Generated/catalog/types.ts":{"digest":"${d}","kind":"types","owners":[["schema","item"]]},"${path}":{`,
    ],
    [
      "file/directory alias",
      `"${path}":{`,
      `"${path}":{"digest":"${d}","kind":"types","owners":[["schema","item"]]},"${path}/nested.ts":{`,
    ],
  ])("does not expose untrusted state for %s", (_label, before, after) => {
    expect(bytes).toContain(before);
    const result = parseBaselineLock(bytes.replace(before, after));
    expect(result).toMatchObject({
      ok: false,
      diagnostics: [{ code: "SYNC_LOCK_INVALID" }],
    });
    expect(result).not.toHaveProperty("value");
    expect(JSON.stringify(result)).not.toMatch(
      /SYNTHETIC_SECRET|fixtures\.invalid/u,
    );
  });

  it.each([
    "",
    bytes.trimEnd(),
    `\ufeff${bytes}`,
    bytes.replace("\n", "\r\n"),
    "é".repeat(140_000),
  ])("refuses noncanonical or over-budget input", (input) => {
    expect(parseBaselineLock(input).ok).toBe(false);
  });
});

it("matches the Core pinned store without taking a path from the lock", () => {
  expect(snapshotPath("catalog", d)).toBe(
    `frontspan/contracts/.snapshots/catalog/${"f".repeat(64)}.json`,
  );
  expect(snapshotPath("../catalog", d)).toBeUndefined();
  expect(snapshotPath("catalog", d.toUpperCase())).toBeUndefined();
});

it("intersects paths with the exact effective root but does not infer ownership", () => {
  expect(withinGeneratedRoot(path, "src/generated")).toBe(true);
  expect(
    withinGeneratedRoot("src/generated-other/types.ts", "src/generated"),
  ).toBe(false);
  expect(withinGeneratedRoot(path, "src/Generated")).toBe(false);
  expect(
    withinGeneratedRoot("frontspan/contracts/type.ts", "frontspan/contracts"),
  ).toBe(false);
  expect(withinGeneratedRoot("src/generated", "src/generated")).toBe(false);
});

it("projects finalized owners in lock order even when encoded schema tuple ordering differs", () => {
  const item = '["catalog","catalog.json","/definitions/Item"]';
  const detail = '["catalog","catalog.json","/definitions/ItemDetail"]';
  // Schema planning orders JSON-encoded owner tuples, which puts the longer ID first here.
  const longer = ["schema", detail] as const;
  const shorter = ["schema", item] as const;
  const owners = [longer, shorter] as const;
  const pin = artifactPin({
    path,
    kind: "schemas",
    content: "synthetic bytes\n",
    dependencies: [],
    digest: d,
    owners,
  });
  expect(pin).toEqual({
    kind: "schemas",
    owners: [shorter, longer],
    digest: d,
  });
  expect(pin.owners[0]).not.toBe(shorter);
  expect(owners).toEqual([longer, shorter]);
  const lock = bytes
    .replace('"kind":"types"', '"kind":"schemas"')
    .replace(
      '[["endpoint","catalog.read"],["schema","item"]]',
      JSON.stringify(pin.owners),
    );
  expect(parseBaselineLock(lock).ok).toBe(true);
});
