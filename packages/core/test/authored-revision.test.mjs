import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, expect, test } from "vitest";
import { inspectRevision, previewMigration } from "../src/config-writer.ts";

const rootFile = "frontspan.config.json";
const text = '{ "schemaVersion": 1, "project": { "name": "synthetic" } }\r\n';
const profile = '{"schemaVersion":1,"name":"dev"}';
let root;
const inspect = () => inspectRevision(root, { evidence: [] });
const inspectAuthoredMigration = (root, baseRevision, targetVersion) =>
  previewMigration(root, { evidence: [] }, { baseRevision, targetVersion });
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "frontspan-revision-"));
  await writeFile(join(root, rootFile), text);
});
afterEach(async () => rm(root, { recursive: true, force: true }));

test("CFG-04: stable exact bytes, including whitespace, without lock/cache writes", async () => {
  const first = await inspect();
  expect(first.documents).toMatchObject([
    {
      file: rootFile,
      digest: `sha256:${createHash("sha256").update(text).digest("hex")}`,
    },
  ]);
  expect(await inspectAuthoredMigration(root, first.revision, 1)).toMatchObject(
    {
      ok: true,
      plan: { baseRevision: first.revision, changes: [] },
    },
  );
  expect(await inspect()).toEqual(first);
  expect(await readdir(root)).toEqual([rootFile]);
  expect(await readFile(join(root, rootFile), "utf8")).toBe(text);
  await writeFile(join(root, rootFile), text.trim());
  expect(await inspectAuthoredMigration(root, first.revision, 1)).toMatchObject(
    { ok: false, reason: "stale" },
  );
  expect(await readFile(join(root, rootFile), "utf8")).toBe(text.trim());
});

test("CFG-04: membership and document names participate, not just parsed values", async () => {
  const initial = await inspect();
  const dir = join(root, "frontspan/environments");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "one.json"), profile);
  const added = await inspect();
  expect(added.ok).toBe(true);
  expect(added.revision).not.toBe(initial.revision);
  await rename(join(dir, "one.json"), join(dir, "two.json"));
  const renamed = await inspect();
  expect(renamed.ok).toBe(true);
  expect(renamed.revision).not.toBe(added.revision);
  await rm(join(dir, "two.json"));
  expect((await inspect()).revision).toBe(initial.revision);
});

test("CFG-04: unsupported targets and unknown authored versions are not rewritten", async () => {
  const { revision } = await inspect();
  for (const version of [0, 2]) {
    expect(await inspectAuthoredMigration(root, revision, version)).toEqual({
      ok: false,
      reason: "unsupported-migration",
    });
    const unknown = text.replace('Version": 1', `Version": ${version}`);
    await writeFile(join(root, rootFile), unknown);
    expect(await inspectAuthoredMigration(root, revision, 1)).toMatchObject({
      ok: false,
      diagnostics: [{ code: "CFG_UNKNOWN_VERSION" }],
    });
    expect(await readFile(join(root, rootFile), "utf8")).toBe(unknown);
    await writeFile(join(root, rootFile), text);
  }
  expect(await readdir(root)).toEqual([rootFile]);
});

test("CFG-04: invalid UTF-8 and symlinks cannot produce revision evidence", async () => {
  const file = join(root, rootFile);
  await writeFile(file, new Uint8Array([255]));
  expect(await inspect()).toMatchObject({
    ok: false,
    diagnostics: [{ code: "CFG_INVALID_JSON" }],
  });
  await rename(file, join(root, "unrelated"));
  await symlink("unrelated", file);
  expect(await inspect()).toMatchObject({
    ok: false,
    diagnostics: [{ code: "CFG_INVALID_PATH" }],
  });
});
