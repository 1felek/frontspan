import { spawnSync } from "node:child_process";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { URL } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  applyTransaction,
  prepareTransaction,
  previewTransactionRecovery,
  recoverTransaction,
} from "../src/config-transaction.mjs";

import { previewRecovery, applyRecovery } from "../src/config-writer.ts";

const changes = [
  "frontspan.config.json",
  "frontspan/environments/dev.json",
  "frontspan/environments/test.json",
].map((file, i) => ({
  file,
  before: `{ "synthetic": ${i} }\r\n`,
  after: `{"synthetic":${i + 3}}\n`,
}));
const store = ".cache/frontspan-transactions";
let root;
const at = (name) => join(root, name);
const bytes = () =>
  Promise.all(changes.map((c) => readFile(at(c.file), "utf8")));
const old = changes.map((c) => c.before),
  output = changes.map((c) => c.after);
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "frontspan-transaction-"));
  await mkdir(at(dirname(changes[1].file)), { recursive: true });
  for (const e of changes)
    await writeFile(at(e.file), e.before, { mode: 0o640 });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

// Kill a real writer, including its JS heap. Only the caller's copy of the
// receipt survives. Interpose on syscalls in that child, not on production code.
function crash(phase) {
  const url = new URL("../src/config-transaction.mjs", import.meta.url).href;
  const job = `import fs from 'node:fs/promises'; import {writeSync} from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
 const [root,changes,phase] = JSON.parse(process.argv[1]);
 const original = fs.rename; let n=0;
 fs.rename=async (...args)=>{if(phase==='staged')process.exit(71); await original(...args); if(++n===phase)process.exit(71);};
 syncBuiltinESMExports();
 const tx = await import(${JSON.stringify(url)});
 const receipt = await tx.prepareTransaction(root,changes);
 writeSync(1, JSON.stringify(receipt));
 await tx.applyTransaction(root,receipt,changes,async()=>{if(phase==='locked')process.exit(71);});`;
  const child = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", job, JSON.stringify([root, changes, phase])],
    { encoding: "utf8", timeout: 5000 },
  );
  expect(child.status, child.stderr).toBe(71);
  return JSON.parse(child.stdout);
}

test("prepare is read-only, plain JSON is not apply authority, and replacement preserves mode", async () => {
  const r = await prepareTransaction(root, [...changes].reverse());
  expect(Object.isFrozen(r)).toBe(true);
  expect(await readdir(root)).not.toContain(".cache");
  await expect(
    applyTransaction(root, { ...r }, changes, () => true),
  ).rejects.toMatchObject({ code: "TX_INVALID" });
  expect(await applyTransaction(root, r, changes, () => true)).toEqual({
    status: "applied",
  });
  expect(await bytes()).toEqual(output);
  expect((await lstat(at(changes[0].file))).mode & 0o777).toBe(0o640);
  expect(
    (await readdir(at(store))).filter((name) => name !== ".gitignore"),
  ).toEqual([]);
  await expect(
    applyTransaction(root, r, changes, () => true),
  ).rejects.toMatchObject({ code: "TX_INVALID" });
});
test.each([false, "yes", new Error("secret path")])(
  "rejects a failed validation before changing authored files",
  async (value) => {
    const r = await prepareTransaction(root, changes);
    await expect(
      applyTransaction(root, r, changes, async () => {
        if (value instanceof Error) throw value;
        return value;
      }),
    ).rejects.toMatchObject({
      code: "TX_REVALIDATE",
      message: "The planner did not revalidate this transaction.",
    });
    expect(await bytes()).toEqual(old);
    expect(
      (await readdir(at(store))).filter((name) => name !== ".gitignore"),
    ).toEqual([]);
  },
);
test("rechecks old bytes after obtaining the lock", async () => {
  const r = await prepareTransaction(root, changes);
  await expect(
    applyTransaction(root, r, changes, () =>
      writeFile(at(changes[2].file), "editor"),
    ),
  ).rejects.toMatchObject({ code: "TX_CONFLICT" });
  expect(await bytes()).toEqual([old[0], old[1], "editor"]);
});
test("live writer excludes another apply and explicit recovery", async () => {
  const a = await prepareTransaction(root, changes),
    b = await prepareTransaction(root, changes);
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const pending = applyTransaction(root, a, changes, async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  try {
    await expect(
      applyTransaction(root, b, changes, () => true),
    ).rejects.toMatchObject({ code: "TX_BUSY" });
    await expect(previewTransactionRecovery(root, a)).rejects.toMatchObject({
      code: "TX_BUSY",
    });
    await expect(recoverTransaction(root, a)).rejects.toMatchObject({
      code: "TX_BUSY",
    });
    // The checkout alone must not persuade another process the live writer died.
    const url = new URL("../src/config-transaction.mjs", import.meta.url).href;
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const tx=await import(${JSON.stringify(url)});const [root,r]=JSON.parse(process.argv[1]);try{await tx.recoverTransaction(root,r)}catch(e){console.log(e.code)}`,
        JSON.stringify([root, a]),
      ],
      { encoding: "utf8", timeout: 5000 },
    );
    expect(child.stdout.trim()).toBe("TX_BUSY");
    expect(await bytes()).toEqual(old);
  } finally {
    release.resolve();
    await pending;
  }
});
test.each([
  ["locked", "discard"],
  ["staged", "discard"],
  [1, "rollback"],
  [2, "rollback"],
  [3, "rollback"],
])(
  "recovers child exit at %s using only caller-retained receipt",
  async (phase, action) => {
    const r = crash(phase);
    const initial = await bytes();
    expect(await previewTransactionRecovery(root, r)).toMatchObject({ action });
    expect(await bytes()).toEqual(initial);
    expect(await recoverTransaction(root, r)).toEqual({ action });
    expect(await bytes()).toEqual(old);
    expect(
      (await readdir(at(store))).filter((name) => name !== ".gitignore"),
    ).toEqual([]);
  },
);
test("one concurrent recovery wins; the losing recovery never changes files", async () => {
  const r = crash(2);
  const results = await Promise.allSettled([
    recoverTransaction(root, r),
    recoverTransaction(root, r),
  ]);
  expect(results.filter((v) => v.status === "fulfilled")).toHaveLength(1);
  expect(await bytes()).toEqual(old);
});
test("invalid receipt, substituted journal and third-state last file preserve the entire transaction", async () => {
  const r = crash(2),
    journal = at(`${store}/project.lock`),
    original = await readFile(journal);
  for (const input of [
    undefined,
    {},
    { ...r, digest: `sha256:${"0".repeat(64)}` },
  ])
    await expect(recoverTransaction(root, input)).rejects.toMatchObject({
      code: "TX_INVALID",
    });
  await writeFile(
    journal,
    original.toString().replace("environments", "credentials"),
  );
  await expect(recoverTransaction(root, r)).rejects.toMatchObject({
    code: "TX_INVALID",
  });
  expect(await bytes()).toEqual([output[0], output[1], old[2]]);
  await writeFile(journal, original);
  await writeFile(at(changes[2].file), "third state");
  await expect(recoverTransaction(root, r)).rejects.toMatchObject({
    code: "TX_CONFLICT",
  });
  expect(await bytes()).toEqual([output[0], output[1], "third state"]);
  expect(await readFile(journal)).toEqual(original);
  expect(
    (await readdir(at(store))).filter((name) => name !== ".gitignore"),
  ).toEqual(["project.lock"]);
});
test("the receipt cannot authorize a copied checkout", async () => {
  const r = crash(1),
    copy = at("copy");
  await mkdir(join(copy, store), { recursive: true, mode: 0o700 });
  await writeFile(
    join(copy, store, "project.lock"),
    await readFile(at(`${store}/project.lock`)),
    { mode: 0o600 },
  );
  await expect(recoverTransaction(copy, r)).rejects.toMatchObject({
    code: "TX_INVALID",
  });
});
test("refuses target symlinks, hard links, protected names and linked ancestors", async () => {
  const file = at(changes[0].file),
    displaced = at("original");
  await rename(file, displaced);
  await symlink(displaced, file);
  await expect(prepareTransaction(root, changes)).rejects.toMatchObject({
    code: "TX_CONFLICT",
  });
  await unlink(file);
  await link(displaced, file);
  await expect(prepareTransaction(root, changes)).rejects.toMatchObject({
    code: "TX_CONFLICT",
  });
  for (const file of [
    ".git/a.json",
    "frontspan/node_modules/a.json",
    "frontspan/contracts/a.json",
    "frontspan/frontspan.lock.json",
    "frontspan/../secret.json",
  ])
    await expect(
      prepareTransaction(root, [{ ...changes[0], file }]),
    ).rejects.toMatchObject({ code: "TX_INVALID" });
  await unlink(file);
  await rename(displaced, file);
  const r = crash(1);
  await rename(at("frontspan"), at("original"));
  await symlink(at("original"), at("frontspan"));
  await expect(recoverTransaction(root, r)).rejects.toMatchObject({
    code: "TX_CONFLICT",
  });
  expect(await readFile(file, "utf8")).toBe(output[0]);
});
test("unknown scratch, unsafe modes, and linked staging storage fail closed", async () => {
  const file = at(changes[0].file);
  await chmod(file, 0o755);
  await expect(prepareTransaction(root, changes)).rejects.toMatchObject({
    code: "TX_CONFLICT",
  });
  await chmod(file, 0o640);
  const r = await prepareTransaction(root, changes);
  await symlink(at("frontspan"), at(".cache"));
  await expect(
    applyTransaction(root, r, changes, () => true),
  ).rejects.toMatchObject({ code: "TX_CONFLICT" });
  await unlink(at(".cache"));
  const crashed = crash(1);
  const unknown = at(`${store}/${crashed.id}.stage`);
  await writeFile(unknown, "user data");
  await expect(recoverTransaction(root, crashed)).rejects.toMatchObject({
    code: "TX_MANUAL",
  });
  expect(await readFile(unknown, "utf8")).toBe("user data");
  expect(await bytes()).toEqual([output[0], old[1], old[2]]);
});

test("a non-prefix output cannot be the result of apply or rollback", async () => {
  const r = crash(1);
  await writeFile(at(changes[2].file), output[2]);
  await expect(recoverTransaction(root, r)).rejects.toMatchObject({
    code: "TX_CONFLICT",
  });
  expect(await bytes()).toEqual([output[0], old[1], output[2]]);
});

test("oversized text and case-folded collisions are rejected without writes", async () => {
  await expect(
    prepareTransaction(root, [
      { ...changes[0], after: "a".repeat(256 * 1024 + 1) },
    ]),
  ).rejects.toMatchObject({ code: "TX_INVALID" });
  await expect(
    prepareTransaction(root, [
      changes[1],
      { ...changes[1], file: "frontspan/environments/Dev.json" },
    ]),
  ).rejects.toMatchObject({ code: "TX_INVALID" });
  expect(await readdir(root)).not.toContain(".cache");
});

test("preserves an ambiguous recovery claim and unknown private directory entries", async () => {
  const r = crash(1),
    claim = at(`${store}/${r.id}.recover`),
    unknown = at(`${store}/unrelated`);
  await mkdir(claim, { mode: 0o700 });
  await writeFile(join(claim, "note"), "manual inspection");
  await expect(recoverTransaction(root, r)).rejects.toMatchObject({
    code: "TX_BUSY",
  });
  expect(await bytes()).toEqual([output[0], old[1], old[2]]);
  expect(await readFile(join(claim, "note"), "utf8")).toBe("manual inspection");
  await rename(claim, unknown);
  await recoverTransaction(root, r);
  expect(await readFile(join(unknown, "note"), "utf8")).toBe(
    "manual inspection",
  );
});

test("internal service requires the trusted receipt and confirmation of the inspected recovery state", async () => {
  const receipt = crash(1);
  const expected = await bytes();
  const incomplete = { id: receipt.id, digest: receipt.digest };
  expect(await readFile(at(store + "/project.lock"), "utf8")).not.toContain(
    receipt.proof,
  );
  expect(await previewRecovery(root, incomplete)).toEqual({
    ok: false,
    reason: "manual-recovery",
  });
  const preview = await previewRecovery(root, receipt);
  expect(preview).toMatchObject({ ok: true, action: "rollback" });
  for (const r of [
    undefined,
    incomplete,
    { ...receipt, proof: "ffffffff-ffff-ffff-ffff-ffffffffffff" },
  ]) {
    expect(await applyRecovery(root, r, preview.stateDigest)).toEqual({
      ok: false,
      reason: "manual-recovery",
    });
  }
  expect(
    await applyRecovery(root, receipt, "sha256:" + "f".repeat(64)),
  ).toEqual({ ok: false, reason: "manual-recovery" });
  expect(await bytes()).toEqual(expected);
  expect(await applyRecovery(root, receipt, preview.stateDigest)).toEqual({
    ok: true,
    action: "rollback",
  });
  expect(await bytes()).toEqual(old);
});
