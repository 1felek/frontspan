import { spawn } from "node:child_process";
import { once } from "node:events";
import process from "node:process";
import { URL } from "node:url";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { inspectRevision } from "../src/writer-api.js";
import {
  prepareTransaction,
  applyTransaction,
  previewTransactionRecovery,
} from "../src/config-transaction.mjs";
import {
  prepareSyncTransaction,
  applySyncTransaction,
  previewSyncTransactionRecovery,
  recoverSyncTransaction,
} from "../src/sync-journal.mjs";
import {
  applySyncPlan,
  prepareSyncApply,
} from "../src/sync-transaction-api.js";

const digest = (data) =>
  "sha256:" + createHash("sha256").update(data).digest("hex");
const canonical = (value) =>
  Array.isArray(value)
    ? `[${value.map(canonical).join(",")}]`
    : value !== null && typeof value === "object"
      ? `{${Object.keys(value)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
          .join(",")}}`
      : JSON.stringify(value);
const baseline = "frontspan/frontspan.lock.json";
const paths = [
  "src/generated/new.ts",
  "src/generated/old.ts",
  "src/generated/types.ts",
  "src/generated/verify.ts",
];
const config = '{"project":{"name":"synthetic"},"schemaVersion":1}\n';
const options = { evidence: [] };
const pin = (body, domain = "widgets") => ({
  kind: "types",
  owners: [["domain", domain]],
  digest: digest(body),
});
const oldText = "export type Old = string;\n";
const nextText = "export type Next = string;\n";
const keep = "export type Keep = string;\n";
const toolchain = {
  frontspan: "0.0.0",
  parser: "1.18.1",
  emitter: "0.0.0",
  formatter: "3.10.1",
};
const policyDigest = digest("fixture policy");
const lock = (artifacts) => ({
  lockVersion: 1,
  irVersion: 1,
  configSchemaVersion: 1,
  generationInputDigest: digest(canonical(artifacts)),
  policyDigest,
  toolchain,
  resources: {},
  endpoints: {},
  artifacts,
});

async function fixture(run) {
  const root = await mkdtemp(join(tmpdir(), "frontspan-sync-tx-"));
  const at = (file) => join(root, file);
  const put = async (file, content) => {
    await mkdir(dirname(at(file)), { recursive: true });
    await writeFile(at(file), content);
  };
  const old = lock({
    [paths[1]]: pin(oldText),
    [paths[2]]: pin(oldText),
    [paths[3]]: pin(keep),
  });
  const next = lock({
    [paths[0]]: pin(nextText),
    [paths[2]]: pin(nextText),
    [paths[3]]: pin(keep, "different"),
  });
  const before = canonical(old) + "\n",
    after = canonical(next) + "\n";
  try {
    await put("frontspan.config.json", config);
    await put(baseline, before);
    await put(paths[1], oldText);
    await put(paths[2], oldText);
    await put(paths[3], keep);
    const revision = await inspectRevision(root, options);
    expect(revision.ok).toBe(true);
    const payload = {
      kind: "frontspan.sync-plan",
      version: 1,
      generatedRoot: "src/generated",
      baseConfigRevision: revision.revision,
      lock: { oldDigest: digest(before), nextDigest: digest(after) },
      candidateSnapshots: [],
      generation: {
        configDigest: digest(config),
        generationInputDigest: next.generationInputDigest,
        policyDigest,
        toolchain,
      },
      classification: "review-required",
      changes: [
        {
          id: digest("test-review-fact"),
          boundary: "artifact",
          kind: "ownership",
          severity: "review-required",
        },
      ],
      impact: { artifacts: paths, endpoints: [] },
      artifacts: paths.map((path) => ({
        path,
        old: old.artifacts[path] ?? null,
        next: next.artifacts[path] ?? null,
      })),
    };
    const evidence = {
      planText: canonical(payload),
      nextLockText: after,
      nextArtifacts: {
        [paths[0]]: nextText,
        [paths[2]]: nextText,
        [paths[3]]: keep,
      },
    };
    const entries = payload.artifacts.map(({ path: file, old }) => ({
      file,
      beforeDigest: old?.digest ?? null,
      after: evidence.nextArtifacts[file] ?? null,
    }));
    entries.push({ file: baseline, beforeDigest: digest(before), after });
    await run({ root, at, put, before, after, payload, evidence, entries });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const read = (file) => readFile(file, "utf8");

test("revalidates under lock and only writes the exact manifest transition", async () =>
  fixture(async ({ root, at, evidence, after }) => {
    const identity = await lstat(at(paths[3]), { bigint: true });
    let calls = 0;
    const prepared = await prepareSyncApply(
      root,
      options,
      digest(evidence.planText),
      async () => {
        if (++calls === 2)
          expect(
            JSON.parse(
              await read(at(".cache/frontspan-transactions/project.lock")),
            ).version,
          ).toBe(2);
        return evidence;
      },
    );
    expect(prepared).toMatchObject({
      ok: true,
      receipt: { version: 2, kind: "sync" },
    });
    await expect(lstat(at(".cache"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(applySyncPlan(root, prepared.receipt)).resolves.toEqual({
      ok: true,
      status: "applied",
    });
    await expect(read(at(paths[0]))).resolves.toBe(nextText);
    await expect(read(at(paths[1]))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(read(at(paths[2]))).resolves.toBe(nextText);
    await expect(read(at(baseline))).resolves.toBe(after);
    expect((await lstat(at(paths[3]), { bigint: true })).ino).toBe(
      identity.ino,
    );
    expect(calls).toBe(2);
    await expect(applySyncPlan(root, prepared.receipt)).resolves.toMatchObject({
      ok: false,
    });
  }));

test("rejects mismatched plans, unsafe rows and role-stale config without writing", async () =>
  fixture(async ({ root, at, put, before, evidence, payload }) => {
    const outside = {
      ...payload,
      artifacts: [
        ...payload.artifacts,
        { path: "src/handwritten.ts", old: pin(keep), next: null },
      ],
    };
    for (const planText of [evidence.planText + "\n", canonical(outside)]) {
      await expect(
        prepareSyncApply(root, options, digest(planText), () => ({
          ...evidence,
          planText,
        })),
      ).resolves.toMatchObject({ ok: false });
    }
    const prepared = await prepareSyncApply(
      root,
      options,
      digest(evidence.planText),
      () => evidence,
    );
    expect(prepared.ok).toBe(true);
    await put("frontspan.config.json", config + "\n");
    await expect(applySyncPlan(root, prepared.receipt)).resolves.toMatchObject({
      ok: false,
      code: "TX_REVALIDATE",
    });
    await expect(read(at(baseline))).resolves.toBe(before);
    await expect(read(at(paths[1]))).resolves.toBe(oldText);
    await expect(
      lstat(at(".cache/frontspan-transactions/project.lock")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  }));

test("keeps baseline last, rolls back the verified prefix and refuses a reappearing deletion", async () => {
  for (const reappear of [false, true])
    await fixture(async ({ root, at, put, before, entries }) => {
      const receipt = await prepareSyncTransaction(
        root,
        entries,
        () => true,
        undefined,
        async () => {
          expect(await read(at(baseline))).toBe(before);
          expect(await read(at(paths[0]))).toBe(nextText);
          expect(await read(at(paths[2]))).toBe(nextText);
          await expect(lstat(at(paths[1]))).rejects.toMatchObject({
            code: "ENOENT",
          });
          return false;
        },
      );
      await expect(applySyncTransaction(root, receipt)).rejects.toMatchObject({
        code: "TX_REVALIDATE",
      });
      await expect(
        previewTransactionRecovery(root, receipt),
      ).rejects.toMatchObject({ code: "TX_INVALID" });
      const preview = await previewSyncTransactionRecovery(root, receipt);
      expect(preview.action).toBe("rollback");
      if (reappear) {
        await put(paths[1], oldText);
        await expect(
          recoverSyncTransaction(root, receipt, preview.stateDigest),
        ).rejects.toMatchObject({ code: "TX_CONFLICT" });
        expect(await read(at(paths[1]))).toBe(oldText);
        expect(await read(at(paths[0]))).toBe(nextText);
      } else {
        await expect(
          recoverSyncTransaction(root, receipt, preview.stateDigest),
        ).resolves.toEqual({ action: "rollback" });
        expect(await read(at(paths[1]))).toBe(oldText);
        expect(await read(at(paths[2]))).toBe(oldText);
        await expect(lstat(at(paths[0]))).rejects.toMatchObject({
          code: "ENOENT",
        });
      }
      expect(await read(at(baseline))).toBe(before);
    });
});

test("excludes configuration and Sync transactions in both directions", async () => {
  for (const syncFirst of [false, true])
    await fixture(async ({ root, entries }) => {
      const changes = [
        { file: "frontspan.config.json", before: config, after: config + "\n" },
      ];
      const first = Promise.withResolvers(),
        release = Promise.withResolvers();
      const checkpoint = async () => {
        first.resolve();
        await release.promise;
        return true;
      };
      const configReceipt = await prepareTransaction(root, changes);
      const syncReceipt = await prepareSyncTransaction(
        root,
        entries,
        syncFirst ? checkpoint : () => true,
      );
      const pending = syncFirst
        ? applySyncTransaction(root, syncReceipt)
        : applyTransaction(root, configReceipt, changes, checkpoint);
      await first.promise;
      try {
        await expect(
          syncFirst
            ? applyTransaction(root, configReceipt, changes, () => true)
            : applySyncTransaction(root, syncReceipt),
        ).rejects.toMatchObject({ code: "TX_BUSY" });
      } finally {
        release.resolve();
        await pending;
      }
    });
});

test("refuses portable aliases and changed target-parent identity", async () => {
  for (const alias of [true, false])
    await fixture(async ({ root, at, put, entries }) => {
      if (alias) {
        await put("src/generated/NEW.ts", "do not adopt");
        await expect(
          prepareSyncTransaction(root, entries, () => true),
        ).rejects.toMatchObject({ code: "TX_CONFLICT" });
      } else {
        const receipt = await prepareSyncTransaction(root, entries, () => true);
        await rename(at("src/generated"), at("src/moved"));
        await put(paths[1], oldText);
        await put(paths[2], oldText);
        await put(paths[3], keep);
        await expect(applySyncTransaction(root, receipt)).rejects.toMatchObject(
          { code: "TX_CONFLICT" },
        );
      }
    });
});

test("recovers after a separate process is killed at the verified pre-baseline cut", async () =>
  fixture(async ({ root, at, before, entries }) => {
    const moduleUrl = new URL("../src/sync-journal.mjs", import.meta.url).href;
    const source = `import {prepareSyncTransaction,applySyncTransaction} from ${JSON.stringify(moduleUrl)};
    process.once("message", async ({root,entries}) => {
      const receipt = await prepareSyncTransaction(root, entries, () => true, undefined, () => {
        process.on("message", () => {});
        process.send(receipt);
        return new Promise(() => {});
      });
      await applySyncTransaction(root,receipt);
    });`;
    const child = spawn(
      process.execPath,
      ["--input-type=module", "--eval", source],
      { stdio: ["ignore", "ignore", "inherit", "ipc"] },
    );
    const exit = once(child, "exit");
    const message = once(child, "message", {
      signal: globalThis.AbortSignal.timeout(4000),
    });
    let receipt;
    try {
      child.send({ root, entries });
      [receipt] = await message;
      await expect(
        previewSyncTransactionRecovery(root, receipt),
      ).rejects.toMatchObject({ code: "TX_BUSY" });
      expect(await read(at(baseline))).toBe(before);
      expect(await read(at(paths[0]))).toBe(nextText);
    } finally {
      child.kill("SIGKILL");
      expect((await exit)[1]).toBe("SIGKILL");
    }
    const preview = await previewSyncTransactionRecovery(root, receipt);
    expect(preview.action).toBe("rollback");
    await expect(
      recoverSyncTransaction(root, receipt, preview.stateDigest),
    ).resolves.toEqual({ action: "rollback" });
    expect(await read(at(paths[1]))).toBe(oldText);
    expect(await read(at(baseline))).toBe(before);
  }));
