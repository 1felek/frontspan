import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inspectRevision } from "@frontspan/core/config-writer";
import { expect, it, vi } from "vitest";
import { finalizeArtifacts } from "../../src/artifacts/index.js";
import { planGeneration } from "../../src/plan/index.js";
import { artifactPin, baselineLockPath } from "../../src/sync/baseline-lock.js";
import {
  applyReviewedSync,
  prepareReviewedSync,
} from "../../src/sync/live-transaction.js";
import { generationInputDigest } from "../../src/sync/regenerate.js";
import { verifySnapshot } from "../../src/sync/snapshot.js";
import { previewSyncTransition } from "../../src/sync/transition.js";
import { emitTypeArtifacts } from "../../src/types/index.js";
import { snapshot } from "./ownership-fixture.mjs";
import {
  bytes,
  digest,
  endpoint,
  fixture,
  item,
  pass,
  resource,
} from "./snapshot-fixture.mjs";

const options = { evidence: [] };
const settings = {
  generatedRoot: "src/generated",
  configDigest: digest("reviewed synthetic settings"),
  policyDigest: digest("reviewed fixture policy"),
  profile: { mode: "types" },
  toolchain: {
    frontspan: "0.0.0",
    emitter: "0.0.0",
    parser: "1.18.1",
    formatter: "3.10.1",
  },
};
const handwritten = {
  "src/generated/catalog/notes.ts": "// handwritten\n",
  "src/features/editor.ts": "// independent file\n",
};
const scratch = ".cache/frontspan-transactions/project.lock";

function pinned(value) {
  const captured = bytes(value);
  const verified = pass(verifySnapshot(resource, captured));
  const input = {
    ir: verified.selectedIR,
    generatedRoot: settings.generatedRoot,
  };
  const planned = pass(planGeneration(input));
  const artifacts = pass(
    finalizeArtifacts(planned, pass(emitTypeArtifacts(input, planned))),
  );
  const lockBytes = bytes({
    lockVersion: 1,
    irVersion: 1,
    configSchemaVersion: 1,
    toolchain: settings.toolchain,
    generationInputDigest: generationInputDigest(settings, planned),
    policyDigest: settings.policyDigest,
    endpoints: verified.endpointPins,
    resources: { [resource]: verified.resourcePin },
    artifacts: Object.fromEntries(
      artifacts.map((entry) => [entry.path, artifactPin(entry)]),
    ),
  });
  return {
    artifacts,
    side: { lockBytes, snapshots: new Map([[resource, captured]]), settings },
  };
}

async function useProject(run) {
  const root = await mkdtemp(join(tmpdir(), "frontspan-live-sync-"));
  const at = (file) => join(root, file);
  const put = async (file, data) => {
    await mkdir(dirname(at(file)), { recursive: true });
    await writeFile(at(file), data);
  };
  const read = (file) => readFile(at(file));
  const diskState = (file) => lstat(at(file), { bigint: true });
  try {
    const baseline = fixture(),
      next = fixture();
    for (const [target, domain] of [
      [baseline, "retired"],
      [next, "added"],
    ]) {
      const id = `${domain}.read`;
      target.endpoints[id] = {
        ...target.endpoints[endpoint],
        id,
        domain,
        policyRef: id,
      };
    }
    next.schemas[item].required = ["branch"];
    const oldSide = pinned(baseline),
      nextSide = pinned(next);
    await put(
      "frontspan.config.json",
      JSON.stringify({
        schemaVersion: 1,
        project: { name: "synthetic" },
        modules: { codegen: true },
      }),
    );
    await put(
      "frontspan/resources/catalog.json",
      JSON.stringify({
        schemaVersion: 1,
        id: resource,
        kind: "http",
        contract: { kind: "file", path: "contracts/catalog.json" },
        upstream: { baseUrl: { kind: "env", name: "CATALOG_URL" } },
        direct: {
          allowed: true,
          publicBaseUrl: { kind: "literal", value: "https://example.invalid" },
        },
      }),
    );
    for (const domain of ["catalog", "added"])
      await put(
        `frontspan/endpoints/${domain}/read.json`,
        JSON.stringify({
          schemaVersion: 1,
          id: `${domain}.read`,
          resourceId: resource,
          name: "readItems",
          domain,
          source: { method: "GET", path: "/items" },
          execution: { mode: "direct" },
          response: { kind: "data" },
        }),
      );
    for (const { side } of [oldSide, nextSide]) {
      const data = side.snapshots.get(resource);
      await put(
        `frontspan/contracts/.snapshots/${resource}/${digest(data).slice(7)}.json`,
        data,
      );
    }
    await put(baselineLockPath, oldSide.side.lockBytes);
    for (const { path, content } of oldSide.artifacts) await put(path, content);
    for (const { path } of nextSide.artifacts)
      await mkdir(dirname(at(path)), { recursive: true });
    for (const [path, body] of Object.entries(handwritten))
      await put(path, body);
    const current = await inspectRevision(root, options);
    expect(current.ok, JSON.stringify(current)).toBe(true);
    async function capture() {
      return {
        baseline: { ...oldSide.side, lockBytes: await read(baselineLockPath) },
        next: nextSide.side,
      };
    }
    const prior = previewSyncTransition({
      baseConfigRevision: current.revision,
      old: oldSide.side,
      next: nextSide.side,
    });
    expect(prior.classification).toBe("breaking");
    await run({
      root,
      read,
      put,
      diskState,
      capture,
      prior,
      oldSide,
      nextSide,
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

it("binds a reviewed mixed transition to actual Core writes and leaves unrelated/unchanged files intact", () =>
  useProject(
    async ({ root, read, diskState, capture, prior, oldSide, nextSide }) => {
      const rows = prior.plan.artifacts;
      expect(rows.some(({ old }) => old === null)).toBe(true);
      expect(rows.some(({ next }) => next === null)).toBe(true);
      expect(
        rows.some(({ old, next }) => old && next && old.digest !== next.digest),
      ).toBe(true);
      const before = await snapshot(root);
      const unchanged = rows.filter(
        ({ old, next }) => old && next && old.digest === next.digest,
      );
      expect(unchanged.length).toBeGreaterThan(0);
      const paths = [
        ...Object.keys(handwritten),
        ...unchanged.map(({ path }) => path),
      ];
      const identities = await Promise.all(paths.map(diskState));
      let recaptures = 0;
      const prepared = await prepareReviewedSync(
        root,
        options,
        prior.planDigest,
        async () => {
          if (++recaptures === 2) {
            expect((await diskState(scratch)).isFile()).toBe(true);
            expect(await read(baselineLockPath)).toEqual(
              oldSide.side.lockBytes,
            );
          }
          return capture();
        },
      );
      expect(prepared).toMatchObject({
        ok: true,
        receipt: { kind: "sync", version: 2 },
      });
      expect(await snapshot(root)).toEqual(before);
      await expect(applyReviewedSync(root, prepared.receipt)).resolves.toEqual({
        ok: true,
        status: "applied",
      });
      expect(recaptures).toBe(2);
      for (const { path, content } of nextSide.artifacts)
        expect((await read(path)).toString("utf8")).toBe(content);
      for (const { path, next } of rows)
        if (!next)
          await expect(diskState(path)).rejects.toMatchObject({
            code: "ENOENT",
          });
      expect(await read(baselineLockPath)).toEqual(nextSide.side.lockBytes);
      for (const [i, file] of paths.entries()) {
        const now = await diskState(file);
        expect([now.ino, now.mtimeNs, now.ctimeNs]).toEqual([
          identities[i].ino,
          identities[i].mtimeNs,
          identities[i].ctimeNs,
        ]);
      }
      await expect(diskState(scratch)).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  ));

it("replays directly on a subclassed promise's fulfillment during both Core captures", () =>
  useProject(async ({ root, read, prior, oldSide, nextSide }) => {
    class CapturePromise extends Promise {}
    const recycled = vi.fn();
    const prepared = await prepareReviewedSync(
      root,
      options,
      prior.planDigest,
      () => {
        const baseline = {
          ...oldSide.side,
          lockBytes: new Uint8Array(oldSide.side.lockBytes),
        };
        const next = {
          ...nextSide.side,
          lockBytes: new Uint8Array(nextSide.side.lockBytes),
        };
        return new CapturePromise((resolve) => {
          globalThis.queueMicrotask(() => {
            resolve({ baseline, next });
            globalThis.queueMicrotask(() => {
              baseline.lockBytes.fill(0);
              next.lockBytes.fill(0);
              recycled();
            });
          });
        });
      },
    );
    expect(prepared.ok).toBe(true);
    expect(recycled).toHaveBeenCalledTimes(1);
    await expect(applyReviewedSync(root, prepared.receipt)).resolves.toEqual({
      ok: true,
      status: "applied",
    });
    expect(recycled).toHaveBeenCalledTimes(2);
    expect(await read(baselineLockPath)).toEqual(nextSide.side.lockBytes);
  }));

it("rejects a root mismatch before replay and normalizes replay errors, not provider rejections", () =>
  useProject(async ({ root, prior, oldSide, nextSide }) => {
    const before = await snapshot(root);
    const failure = Object.assign(new Error("synthetic failure"), {
      code: "TX_IO",
    });
    const readLock = vi.fn(() => {
      throw failure;
    });
    const baseline = {
      ...oldSide.side,
      get lockBytes() {
        return readLock();
      },
    };
    const prepare = (capture) =>
      prepareReviewedSync(root, options, prior.planDigest, capture);
    await expect(
      prepare(() => ({
        baseline,
        next: {
          ...nextSide.side,
          settings: { ...nextSide.side.settings, generatedRoot: "src/other" },
        },
      })),
    ).resolves.toEqual({ ok: false, code: "TX_INVALID" });
    expect(readLock).not.toHaveBeenCalled();

    await expect(
      prepare(() => Promise.resolve({ baseline, next: nextSide.side })),
    ).resolves.toEqual({ ok: false, code: "TX_INVALID" });
    expect(readLock).toHaveBeenCalledTimes(1);

    await expect(prepare(() => Promise.reject(failure))).resolves.toEqual({
      ok: false,
      code: "TX_IO",
    });
    await expect(
      prepare(() => {
        throw failure;
      }),
    ).resolves.toEqual({ ok: false, code: "TX_IO" });
    expect(await snapshot(root)).toEqual(before);
  }));

it("refuses a changed candidate under the shared lock and preserves divergent owned bytes", () =>
  useProject(
    async ({ root, read, put, diskState, capture, prior, oldSide }) => {
      const before = await snapshot(root);
      let recaptures = 0;
      const refused = await prepareReviewedSync(
        root,
        options,
        digest("not the prior plan"),
        capture,
      );
      expect(refused.ok).toBe(false);
      expect(await snapshot(root)).toEqual(before);
      const prepared = await prepareReviewedSync(
        root,
        options,
        prior.planDigest,
        async () => {
          const evidence = await capture();
          return ++recaptures === 2
            ? { ...evidence, next: { ...evidence.next, snapshots: new Map() } }
            : evidence;
        },
      );
      expect(prepared.ok).toBe(true);
      await expect(applyReviewedSync(root, prepared.receipt)).resolves.toEqual({
        ok: false,
        code: "TX_REVALIDATE",
      });
      await expect(diskState(scratch)).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await read(baselineLockPath)).toEqual(oldSide.side.lockBytes);
      const stable = prior.plan.artifacts.find(
        ({ old, next }) => old && next && old.digest === next.digest,
      );
      const stableText = await read(stable.path);
      const stale = await prepareReviewedSync(
        root,
        options,
        prior.planDigest,
        capture,
      );
      expect(stale.ok).toBe(true);
      await put(stable.path, "// unrelated editor content\n");
      await expect(
        applyReviewedSync(root, stale.receipt),
      ).resolves.toMatchObject({ ok: false, code: "TX_CONFLICT" });
      expect((await read(stable.path)).toString("utf8")).toBe(
        "// unrelated editor content\n",
      );
      await put(stable.path, stableText);
      const missing = await prepareReviewedSync(
        root,
        options,
        prior.planDigest,
        capture,
      );
      expect(missing.ok).toBe(true);
      await rm(join(root, stable.path));
      await expect(
        applyReviewedSync(root, missing.receipt),
      ).resolves.toMatchObject({ ok: false, code: "TX_CONFLICT" });
      await expect(diskState(stable.path)).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await read(baselineLockPath)).toEqual(oldSide.side.lockBytes);
    },
  ));
