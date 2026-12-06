import { inspectRevision } from "@frontspan/core/config-writer";
import { URL } from "node:url";
import { expect, it } from "vitest";
import { finalizeArtifacts } from "../../src/artifacts/index.js";
import { planGeneration } from "../../src/plan/index.js";
import { artifactPin, snapshotPath } from "../../src/sync/baseline-lock.js";
import { generationInputDigest } from "../../src/sync/regenerate.js";
import { verifySnapshot } from "../../src/sync/snapshot.js";
import { previewSyncTransition } from "../../src/sync/transition.js";
import {
  applyOfflineRecovery,
  previewOfflineRecovery,
} from "../../src/sync/workflow.js";
import { emitTypeArtifacts } from "../../src/types/index.js";
import { create, path, withProject } from "./ownership-fixture.mjs";
import {
  bytes,
  digest,
  endpoint,
  fixture,
  pass,
  resource,
} from "./snapshot-fixture.mjs";
import {
  assertCleanupOnly,
  assertTargetCut,
  observeTransaction,
  withCutChild,
} from "./transaction-oracle.mjs";

const worker = new URL("./workflow-recovery-child.mjs", import.meta.url);
const store = ".cache/frontspan-transactions";
const mutex = store + "/project.lock";
const generatedRoot = "src/generated";
const paths = [
  "anew/index.ts",
  "anew/types.ts",
  "index.ts",
  "zold/index.ts",
  "zold/types.ts",
].map((file) => generatedRoot + "/" + file);
const firstDeleted = paths[3];

function pinnedSide(domain) {
  const snapshot = fixture();
  const id = domain + ".read";
  snapshot.endpoints = {
    [id]: {
      ...snapshot.endpoints[endpoint],
      id,
      domain,
      policyRef: id,
      query: { kind: "none" },
    },
  };
  const snapshotBytes = bytes(snapshot);
  const { selectedIR, resourcePin, endpointPins } = pass(
    verifySnapshot(resource, snapshotBytes),
  );
  const settings = {
    generatedRoot,
    configDigest: digest("synthetic settings " + domain),
    policyDigest: digest("synthetic policy"),
    toolchain: {
      frontspan: "0.0.0",
      parser: "1.18.1",
      emitter: "0.0.0",
      formatter: "3.10.1",
    },
    profile: { mode: "types" },
  };
  const input = { generatedRoot, ir: selectedIR };
  const plan = pass(planGeneration(input));
  const artifacts = pass(
    finalizeArtifacts(plan, pass(emitTypeArtifacts(input, plan))),
  );
  return {
    artifacts,
    snapshotBytes,
    snapshot: snapshotPath(resource, resourcePin.snapshotDigest),
    settings,
    lockBytes: bytes({
      lockVersion: 1,
      irVersion: 1,
      configSchemaVersion: 1,
      generationInputDigest: generationInputDigest(settings, plan),
      policyDigest: settings.policyDigest,
      toolchain: settings.toolchain,
      resources: { [resource]: resourcePin },
      endpoints: endpointPins,
      artifacts: Object.fromEntries(
        artifacts.map((artifact) => [artifact.path, artifactPin(artifact)]),
      ),
    }),
  };
}

async function withInterruptedApply(cut, run) {
  const old = pinnedSide("zold");
  const next = pinnedSide("anew");
  const baseline = { old: old.lockBytes, next: next.lockBytes };
  const images = paths.map((file) => ({
    path: file,
    before: old.artifacts.find(({ path }) => path === file)?.content ?? null,
    after: next.artifacts.find(({ path }) => path === file)?.content ?? null,
  }));
  await withProject(
    { baselineText: old.lockBytes, old: old.artifacts },
    async ({ root }) => {
      const candidateLock = "candidate-lock.json";
      await create(
        root,
        "frontspan.config.json",
        '{"project":{"name":"synthetic"},"schemaVersion":1}\n',
      );
      await create(
        root,
        "frontspan/resources/catalog.json",
        JSON.stringify({
          schemaVersion: 1,
          id: resource,
          kind: "http",
          contract: { kind: "file", path: "contracts/catalog.json" },
          upstream: { baseUrl: { kind: "env", name: "SYNTHETIC_URL" } },
          direct: {
            allowed: true,
            publicBaseUrl: {
              kind: "literal",
              value: "https://example.invalid",
            },
          },
        }),
      );
      await create(
        root,
        "frontspan/endpoints/anew/read.json",
        JSON.stringify({
          schemaVersion: 1,
          id: "anew.read",
          resourceId: resource,
          domain: "anew",
          name: "readItems",
          source: { method: "GET", path: "/items" },
          execution: { mode: "direct" },
          response: { kind: "data" },
          query: { kind: "none" },
        }),
      );
      await create(root, old.snapshot, old.snapshotBytes);
      await create(root, next.snapshot, next.snapshotBytes);
      await create(root, candidateLock, next.lockBytes);
      await create(
        root,
        generatedRoot + "/anew/manual.ts",
        "// Keep this handwritten file.\n",
      );
      const current = await inspectRevision(root, { evidence: [] });
      expect(current.ok, JSON.stringify(current)).toBe(true);
      const side = ({ lockBytes, snapshotBytes, settings }) => ({
        lockBytes,
        snapshots: new Map([[resource, snapshotBytes]]),
        settings,
      });
      const preview = previewSyncTransition({
        baseConfigRevision: current.revision,
        old: side(old),
        next: side(next),
      });
      expect(preview.classification).toBe("breaking");
      expect(
        preview.plan.artifacts
          .filter(({ old, next }) => old?.digest !== next?.digest)
          .map(({ path }) => path),
      ).toEqual(paths);
      const inputs = {
        baseline: {
          lock: path.baseline,
          snapshot: old.snapshot,
          settings: old.settings,
        },
        next: {
          lock: candidateLock,
          snapshot: next.snapshot,
          settings: next.settings,
        },
      };
      const initial = await observeTransaction(root);
      const committed = cut === "committed-cleanup";
      const applied = committed ? paths : paths.slice(0, 4);
      const lock = committed ? "next" : "old";
      const { receipt, atCut } = await withCutChild(
        worker,
        [
          JSON.stringify({
            root,
            resource,
            inputs,
            planDigest: preview.planDigest,
            cut,
          }),
        ],
        async (child) => {
          const { receipt } = await child.waitFor(cut);
          const atCut = await observeTransaction(root);
          assertTargetCut(initial, atCut, { images, baseline, applied, lock });
          await child.interrupt();
          return { receipt, atCut };
        },
      );
      const interrupted = await observeTransaction(root);
      expect(interrupted.entries).toEqual(atCut.entries);
      expect(interrupted.storage.some(([file]) => file === mutex)).toBe(true);
      const recovery = await previewOfflineRecovery(root, receipt);
      expect(recovery).toMatchObject({
        ok: true,
        action: committed ? "cleanup" : "rollback",
      });
      expect((await observeTransaction(root)).entries).toEqual(
        interrupted.entries,
      );
      await run({
        root,
        receipt,
        recovery,
        initial,
        interrupted,
        images,
        baseline,
        applied,
      });
    },
  );
}

it(
  "explicitly rolls back an interrupted live Sync apply using the reviewed recovery state",
  () =>
    withInterruptedApply(
      "after-delete",
      async ({
        root,
        receipt,
        recovery,
        initial,
        interrupted,
        images,
        baseline,
        applied,
      }) => {
        expect(
          await applyOfflineRecovery(
            root,
            receipt,
            digest("unreviewed recovery state"),
          ),
        ).toMatchObject({ ok: false });
        expect((await observeTransaction(root)).entries).toEqual(
          interrupted.entries,
        );
        expect(
          await applyOfflineRecovery(root, receipt, recovery.stateDigest),
        ).toEqual({ ok: true, action: "rollback" });
        const recovered = await observeTransaction(root);
        assertTargetCut(initial, recovered, {
          images,
          baseline,
          restored: applied.toReversed(),
          rollbackFrom: { applied, lock: "old" },
        });
        expect(recovered.storage.map(([file]) => file)).toEqual([
          store,
          store + "/.gitignore",
        ]);
      },
    ),
  25_000,
);

it(
  "cleans verified scratch without rewriting the committed baseline or artifacts",
  () =>
    withInterruptedApply(
      "committed-cleanup",
      async ({ root, receipt, recovery, interrupted }) => {
        expect(
          await applyOfflineRecovery(root, receipt, recovery.stateDigest),
        ).toEqual({ ok: true, action: "cleanup" });
        const workspace = store + "/" + receipt.id + ".sync";
        const removed = interrupted.storage
          .map(([file]) => file)
          .filter(
            (file) =>
              file === mutex ||
              file === workspace ||
              file.startsWith(workspace + "/"),
          );
        expect(removed.some((file) => file.endsWith(".undo"))).toBe(true);
        assertCleanupOnly(interrupted, await observeTransaction(root), removed);
      },
    ),
  25_000,
);

it(
  "refuses recovery and preserves the whole tree when a deleted artifact reappears with divergent bytes",
  () =>
    withInterruptedApply(
      "after-delete",
      async ({ root, receipt, recovery }) => {
        await create(root, firstDeleted, "// Concurrent editor contents.\n");
        const divergent = await observeTransaction(root);
        expect(await previewOfflineRecovery(root, receipt)).toMatchObject({
          ok: false,
        });
        expect(
          await applyOfflineRecovery(root, receipt, recovery.stateDigest),
        ).toMatchObject({ ok: false });
        expect((await observeTransaction(root)).entries).toEqual(
          divergent.entries,
        );
      },
    ),
  25_000,
);
