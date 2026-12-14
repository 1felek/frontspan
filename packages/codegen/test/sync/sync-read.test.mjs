import { lstat, rm, writeFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { checkOfflineSync, previewOfflineSync } from "../../src/sync-read.js";
import { previewSyncTransition } from "../../src/sync/transition.js";
import { inspectRevision } from "@frontspan/core/config";
import { snapshot } from "./ownership-fixture.mjs";
import { digest } from "./snapshot-fixture.mjs";
import { withWorkflowFixture } from "./workflow-fixture.mjs";

it("checks only baseline evidence and previews the exact #86 digest without writing", () =>
  withWorkflowFixture("breaking", async (f) => {
    const before = await snapshot(f.root);
    const captureCandidate = vi.fn(f.captureCandidate);
    const input = { ...f, captureCandidate };
    expect(await checkOfflineSync(input)).toEqual({
      ok: true,
      status: "clean",
      lockDigest: digest(f.baseline.lockBytes),
    });
    expect(captureCandidate).not.toHaveBeenCalled();
    const revision = await inspectRevision(f.root, f.options);
    expect(revision.ok).toBe(true);
    const expected = previewSyncTransition({
      baseConfigRevision: revision.revision,
      old: await f.captureBaseline(),
      next: await f.captureCandidate(),
    });
    expect(await previewOfflineSync(input)).toEqual({
      ok: true,
      status: "preview",
      classification: "breaking",
      planDigest: expected.planDigest,
      changes: expected.plan.changes,
      impact: expected.plan.impact,
    });
    expect(captureCandidate).toHaveBeenCalledTimes(1);
    expect(await snapshot(f.root)).toEqual(before);
    await expect(lstat(f.at(".cache"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  }));

it("previews the captured bytes even if providers reuse their buffers, maps and settings", () =>
  withWorkflowFixture("breaking", async (f) => {
    const before = await snapshot(f.root);
    const expected = await previewOfflineSync(f);
    expect(expected).toMatchObject({ ok: true, classification: "breaking" });

    const mutable = (side) => ({
      ...side,
      settings: { ...side.settings, toolchain: { ...side.settings.toolchain } },
    });
    const baseline = mutable(await f.captureBaseline());
    const candidate = mutable(await f.captureCandidate());
    const overwrite = (side) => {
      side.lockBytes.fill(0);
      for (const bytes of side.snapshots.values()) bytes.fill(0);
      side.snapshots.clear();
      side.settings.toolchain.formatter = "reused";
    };
    const actual = await previewOfflineSync({
      ...f,
      captureBaseline: () => baseline,
      captureCandidate: () => {
        overwrite(baseline);
        globalThis.queueMicrotask(() => overwrite(candidate));
        return candidate;
      },
    });
    expect(candidate.snapshots.size).toBe(0);
    expect(actual).toEqual(expected);
    expect(await snapshot(f.root)).toEqual(before);
  }));

it("keeps invalid evidence, ownership conflicts and changed-during-read distinct", () =>
  withWorkflowFixture("compatible", async (f) => {
    const captureBaseline = async () => ({
      ...(await f.captureBaseline()),
      lockBytes: new Uint8Array(),
    });
    expect(await checkOfflineSync({ ...f, captureBaseline })).toEqual({
      ok: false,
      reason: "invalid-baseline",
    });
    const captureCandidate = async () => ({
      ...(await f.captureCandidate()),
      lockBytes: new Uint8Array(),
    });
    expect(await previewOfflineSync({ ...f, captureCandidate })).toEqual({
      ok: false,
      reason: "invalid-transition",
    });
    const config = f.at("frontspan.config.json");
    const changedDuringCapture = async () => {
      const side = await f.captureBaseline();
      await writeFile(config, "\n", { flag: "a" });
      return side;
    };
    expect(
      await checkOfflineSync({ ...f, captureBaseline: changedDuringCapture }),
    ).toEqual({ ok: false, reason: "stale" });
    await rm(f.at(f.baseline.artifacts[0].path));
    const before = await snapshot(f.root);
    expect(await checkOfflineSync(f)).toEqual({
      ok: false,
      reason: "ownership-conflict",
    });
    expect(await previewOfflineSync(f)).toEqual({
      ok: false,
      reason: "ownership-conflict",
    });
    expect(await snapshot(f.root)).toEqual(before);
  }));
