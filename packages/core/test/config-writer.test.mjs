import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  inspectRevision,
  previewConfigEdit,
  previewMigration,
  prepareConfigApply,
  applyConfigPlan,
} from "../src/config-writer.ts";

const opts = { evidence: [] };
const rootFile = "frontspan.config.json",
  profile = "frontspan/environments/dev.json";
let root;
const read = (file) => readFile(join(root, file), "utf8");
const put = (file, text) => writeFile(join(root, file), text);
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "frontspan-writer-"));
  await mkdir(join(root, "frontspan/environments"), { recursive: true });
  await put(
    rootFile,
    JSON.stringify({ schemaVersion: 1, project: { name: "synthetic" } }),
  );
  await put(profile, JSON.stringify({ schemaVersion: 1, name: "dev" }));
});
afterEach(async () => rm(root, { recursive: true, force: true }));
async function planFiles(files) {
  const { revision, documents } = await inspectRevision(root, opts);
  const edits = await Promise.all(
    files.map(async (file) => ({
      file,
      expectedDigest: documents.find((d) => d.file === file).digest,
      text: (await read(file)) + "\r\n",
    })),
  );
  const { plan } = await previewConfigEdit(root, opts, {
    baseRevision: revision,
    edits,
  });
  return { plan, edits };
}
test("apply only the approved in-memory plan, return the verified project revision", async () => {
  const { plan, edits } = await planFiles([profile, rootFile]);
  const prep = await prepareConfigApply(root, opts, plan, plan.digest);
  expect(prep.ok).toBe(true);
  expect(await readdir(root)).not.toContain(".cache");
  const apply = (p, r, d = plan.digest) => applyConfigPlan(root, opts, p, d, r);
  for (const [p, r, d] of [
    [{ ...plan }, prep.receipt, plan.digest],
    [plan, { ...prep.receipt }, plan.digest],
    [plan, prep.receipt, "wrong"],
  ])
    expect(await apply(p, r, d)).toMatchObject({ ok: false });
  expect(await apply(plan, prep.receipt)).toEqual({
    ok: true,
    revision: plan.resultRevision,
  });
  expect((await inspectRevision(root, opts)).revision).toBe(
    plan.resultRevision,
  );
  for (const { file, text } of edits) expect(await read(file)).toBe(text);
  expect(await apply(plan, prep.receipt)).toMatchObject({ ok: false });
});
test("concurrent non-target edit after preparation invalidates the entire apply", async () => {
  const { plan } = await planFiles([rootFile]);
  const { receipt } = await prepareConfigApply(root, opts, plan, plan.digest);
  const original = await read(rootFile),
    dirty = (await read(profile)) + " ";
  await put(profile, dirty);
  expect(
    await applyConfigPlan(root, opts, plan, plan.digest, receipt),
  ).toMatchObject({
    ok: false,
    reason: "conflict",
    currentRevision: (await inspectRevision(root, opts)).revision,
  });
  expect(await read(rootFile)).toBe(original);
  expect(await read(profile)).toBe(dirty);
  expect(await readdir(root)).not.toContain(".cache");
});
test("explicit v1 migration no-op needs no receipt and never creates a transaction directory", async () => {
  const { revision } = await inspectRevision(root, opts);
  const { plan } = await previewMigration(root, opts, {
    baseRevision: revision,
    targetVersion: 1,
  });
  expect(await prepareConfigApply(root, opts, plan, plan.digest)).toEqual({
    ok: true,
    receipt: null,
  });
  expect(await applyConfigPlan(root, opts, plan, plan.digest, null)).toEqual({
    ok: true,
    revision,
  });
  expect(await readdir(root)).not.toContain(".cache");
});
