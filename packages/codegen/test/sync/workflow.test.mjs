import {
  lstat,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { regeneratePinned } from "../../src/sync/regenerate.js";
import {
  applyOfflineSync,
  checkOfflineSync,
  prepareOfflineApply,
  runOfflineSync,
} from "../../src/sync/workflow.js";
import { snapshot } from "./ownership-fixture.mjs";
import { digest } from "./snapshot-fixture.mjs";
import { withWorkflowFixture } from "./workflow-fixture.mjs";

vi.mock(import("../../src/sync/regenerate.js"), { spy: true });

const mutex = ".cache/frontspan-transactions/project.lock";
const edited = "// independent editor edit\n";
const diffFixturePath = (f) =>
  f.baseline.artifacts.find(({ path }) => path.endsWith("widgets/types.ts"))
    .path;
const oldLockPath = "frontspan/frontspan.lock.json";
// Exact #86 workflow digests at the integrated checkpoint, before replay reuse.
const approvedDigests = {
  compatible:
    "sha256:d27e8d6d1b762547df3eae5ed553d1c380207dfd75d59890e5633baceebbf8a0",
  breaking:
    "sha256:92760cb24be0e40293da242eda2d8066c9ae078340050c06d304a9923dbac5bb",
  "review-required":
    "sha256:1be4b795c0024a055bd736d1ef58bed7f47bcff1ca63e89fcbc1a82cb5f73a8e",
};

it.each(["compatible", "breaking", "review-required", "invalid"])(
  "checks without a candidate and defaults to a read-only %s preview",
  (kind) =>
    withWorkflowFixture(kind, async (f) => {
      const before = await snapshot(f.root);
      const candidate = vi.fn(f.captureCandidate);
      expect(
        await checkOfflineSync({ ...f, captureCandidate: candidate }),
      ).toEqual({
        ok: true,
        status: "clean",
        lockDigest: digest(f.baseline.lockBytes),
      });
      expect(candidate).not.toHaveBeenCalled();
      const first = await runOfflineSync({ ...f, captureCandidate: candidate });
      const second = await runOfflineSync(f);
      expect(second).toEqual(first);
      if (kind === "invalid") {
        expect(first).toEqual({ ok: false, reason: "invalid-transition" });
        expect(first).not.toHaveProperty("planDigest");
      } else {
        expect(first).toMatchObject({
          ok: true,
          status: "preview",
          classification: f.expected.classification,
          planDigest: /^sha256:[a-f0-9]{64}$/u,
        });
        expect(first.changes).toEqual(
          expect.arrayContaining(
            f.expected.requiredChanges.map((record) =>
              expect.objectContaining(record),
            ),
          ),
        );
        for (const file of f.expected.impactedUnchangedPaths ?? [])
          expect(first.impact.artifacts).toContain(file);
        for (const file of f.expected.unimpactedPaths ?? [])
          expect(first.impact.artifacts).not.toContain(file);
        if (f.expected.impactedPaths)
          expect(first.impact.artifacts).toEqual(f.expected.impactedPaths);
        expect(first).not.toHaveProperty("plan");
      }
      expect(await snapshot(f.root)).toEqual(before);
      await expect(lstat(f.at(".cache"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    }),
);

it.each(["synchronous", "asynchronous", "subclass promise"])(
  "uses captured bytes when %s providers recycle their evidence",
  (kind) =>
    withWorkflowFixture("breaking", async (f) => {
      const before = await snapshot(f.root);
      const expected = await runOfflineSync(f);
      expect(expected.planDigest).toBe(approvedDigests.breaking);

      const mutable = (side) => ({
        ...side,
        then: undefined,
        settings: {
          ...side.settings,
          toolchain: { ...side.settings.toolchain },
        },
      });
      const baseline = mutable(await f.captureBaseline());
      const candidate = mutable(await f.captureCandidate());
      const overwrite = (side) => {
        side.lockBytes.fill(0);
        for (const bytes of side.snapshots.values()) bytes.fill(0);
        side.snapshots.clear();
        side.settings.toolchain.formatter = "reused";
      };
      class CapturePromise extends Promise {}
      const captureBaseline =
        kind === "synchronous" ? () => baseline : async () => baseline;
      const captureCandidate = () => {
        overwrite(baseline);
        if (kind === "synchronous") {
          globalThis.queueMicrotask(() => overwrite(candidate));
          return candidate;
        }
        const deliver = (resolve) => {
          globalThis.queueMicrotask(() => {
            resolve(candidate);
            // A direct fulfillment reaction runs before this recycle job.
            globalThis.queueMicrotask(() => overwrite(candidate));
          });
        };
        return kind === "subclass promise"
          ? new CapturePromise(deliver)
          : new Promise(deliver);
      };
      const actual = await runOfflineSync({
        ...f,
        captureBaseline,
        captureCandidate,
      });
      expect(baseline.snapshots.size).toBe(0);
      expect(candidate.snapshots.size).toBe(0);
      expect(actual).toEqual(expected);
      expect(await snapshot(f.root)).toEqual(before);
    }),
);

it.each(["compatible", "breaking", "review-required"])(
  "requires distinct authority and applies exact %s bytes",
  (kind) =>
    withWorkflowFixture(kind, async (f) => {
      const replay = vi.mocked(regeneratePinned);
      replay.mockClear();
      const { planDigest } = await runOfflineSync(f);
      expect(planDigest).toBe(approvedDigests[kind]);
      expect(replay).toHaveBeenCalledTimes(2);
      const compatible = kind === "compatible";
      const intent = compatible ? "compatible" : "reviewed";
      const before = await snapshot(f.root);
      expect(await prepareOfflineApply(f, intent, planDigest)).toEqual({
        ok: false,
        reason: "authorization-unavailable",
      });
      for (const [badIntent, evidence] of [
        [
          compatible ? "reviewed" : "compatible",
          {
            compatibleOptIn: true,
            priorPlanApproved: true,
            gitReviewVerified: true,
          },
        ],
        [
          intent,
          compatible
            ? { compatibleOptIn: false }
            : { priorPlanApproved: true, gitReviewVerified: false },
        ],
        [
          intent,
          compatible
            ? { priorPlanApproved: true, gitReviewVerified: true }
            : { compatibleOptIn: true, gitReviewVerified: true },
        ],
      ])
        expect(
          await prepareOfflineApply(f, badIntent, planDigest, () => evidence),
        ).toEqual({ ok: false, reason: "not-authorized" });
      expect(
        await prepareOfflineApply(f, intent, digest("another plan"), () => ({
          compatibleOptIn: true,
          priorPlanApproved: true,
          gitReviewVerified: true,
        })),
      ).toEqual({ ok: false, reason: "stale" });
      const canonicalRoot = await realpath(f.root);
      let locked = false;
      const authority = vi.fn(async (request) => {
        expect(request).toEqual({
          projectRoot: canonicalRoot,
          planDigest,
          intent,
          classification: kind,
        });
        try {
          locked = (await lstat(f.at(mutex))).isFile() || locked;
        } catch (error) {
          expect(error.code).toBe("ENOENT");
        }
        return compatible
          ? { compatibleOptIn: true }
          : { priorPlanApproved: true, gitReviewVerified: true };
      });
      const identities = await Promise.all(
        f.baseline.artifacts.map(async ({ path }) => [
          path,
          await lstat(f.at(path), { bigint: true }),
        ]),
      );
      const prepared = await prepareOfflineApply(
        f,
        intent,
        planDigest,
        authority,
      );
      expect(prepared).toMatchObject({
        ok: true,
        receipt: { version: 2, kind: "sync" },
      });
      expect(await snapshot(f.root)).toEqual(before);
      expect(locked).toBe(false);
      // Six previews and one pre-lock recapture, with two role replays each.
      expect(replay).toHaveBeenCalledTimes(14);
      await expect(applyOfflineSync(f.root, prepared.receipt)).resolves.toEqual(
        { ok: true, status: "applied" },
      );
      expect(locked).toBe(true);
      expect(replay).toHaveBeenCalledTimes(16);
      expect(
        authority.mock.calls.every(([r]) => r.planDigest === planDigest),
      ).toBe(true);
      expect(await readFile(f.at(oldLockPath))).toEqual(f.next.lockBytes);
      for (const { path, content } of f.next.artifacts)
        expect(await readFile(f.at(path), "utf8")).toBe(content);
      const replaced = [];
      for (const [path, s] of identities)
        if ((await lstat(f.at(path), { bigint: true })).ino !== s.ino)
          replaced.push(path);
      expect(replaced.sort()).toEqual(f.expected.changedPaths);
      expect(
        await checkOfflineSync({ ...f, captureBaseline: f.captureCandidate }),
      ).toEqual({
        ok: true,
        status: "clean",
        lockDigest: digest(f.next.lockBytes),
      });
      expect(replay).toHaveBeenCalledTimes(17);
      await expect(lstat(f.at(mutex))).rejects.toMatchObject({
        code: "ENOENT",
      });
    }),
);

it("refuses invalid inputs and unsafe observations without publishing an executable digest", async () => {
  await withWorkflowFixture("invalid", async (f) => {
    const before = await snapshot(f.root);
    const verify = vi.fn(() => ({
      priorPlanApproved: true,
      gitReviewVerified: true,
    }));
    expect(
      await prepareOfflineApply(f, "reviewed", digest("non-authority"), verify),
    ).toEqual({ ok: false, reason: "invalid-transition" });
    expect(verify).not.toHaveBeenCalled();
    expect(await snapshot(f.root)).toEqual(before);
  });
  await withWorkflowFixture("compatible", async (f) => {
    const file = f.at(diffFixturePath(f));
    await rename(file, file + ".unowned");
    await symlink(file + ".unowned", file);
    const before = await snapshot(f.root);
    expect(await checkOfflineSync(f)).toEqual({
      ok: false,
      reason: "ownership-conflict",
    });
    expect(await runOfflineSync(f)).toEqual({
      ok: false,
      reason: "ownership-conflict",
    });
    expect(await snapshot(f.root)).toEqual(before);
    await rm(file);
    expect(await checkOfflineSync(f)).toEqual({
      ok: false,
      reason: "ownership-conflict",
    });
  });
});

it.each(["candidate", "revision", "policy", "ownership"])(
  "does not replace the approved digest on under-lock %s drift",
  (axis) =>
    withWorkflowFixture("breaking", async (f) => {
      const { planDigest } = await runOfflineSync(f);
      const config = f.at("frontspan.config.json");
      const file = f.at(diffFixturePath(f));
      const seen = [];
      let revoked = false;
      let changed = false;
      const verify = async (request) => {
        seen.push(request.planDigest);
        if (!changed) {
          try {
            await lstat(f.at(mutex));
          } catch (error) {
            expect(error.code).toBe("ENOENT");
            return { priorPlanApproved: true, gitReviewVerified: true };
          }
          changed = true;
          if (axis === "policy") revoked = true;
          if (axis === "candidate")
            await writeFile(f.at(f.next.lockPath), f.baseline.lockBytes);
          if (axis === "revision")
            await writeFile(config, (await readFile(config, "utf8")) + "\n");
          if (axis === "ownership") await writeFile(file, edited);
        }
        return { priorPlanApproved: !revoked, gitReviewVerified: true };
      };
      const prepared = await prepareOfflineApply(
        f,
        "reviewed",
        planDigest,
        verify,
      );
      expect(prepared.ok).toBe(true);
      expect(await applyOfflineSync(f.root, prepared.receipt)).toMatchObject({
        ok: false,
        code: axis === "ownership" ? "TX_CONFLICT" : "TX_REVALIDATE",
      });
      expect(changed).toBe(true);
      expect(seen.every((x) => x === planDigest)).toBe(true);
      expect(await readFile(f.at(oldLockPath))).toEqual(f.baseline.lockBytes);
      if (axis === "ownership")
        expect(await readFile(file, "utf8")).toBe(edited);
      if (axis === "candidate")
        expect(await readFile(f.at(f.next.lockPath))).toEqual(
          f.baseline.lockBytes,
        );
      if (axis === "revision")
        expect(await readFile(config, "utf8")).toMatch(/\n\n$/u);
      await expect(lstat(f.at(mutex))).rejects.toMatchObject({
        code: "ENOENT",
      });
    }),
);

it("replays a reused candidate object under lock rather than trusting the prior capture", () =>
  withWorkflowFixture("breaking", async (f) => {
    const candidate = await f.captureCandidate();
    const captureCandidate = vi.fn(() => candidate);
    const input = { ...f, captureCandidate };
    const { planDigest } = await runOfflineSync(input);
    const before = await snapshot(f.root);
    const authority = vi.fn(async () => {
      if (authority.mock.calls.length === 3) {
        expect((await lstat(f.at(mutex))).isFile()).toBe(true);
        candidate.lockBytes[0] = 0;
      }
      return { priorPlanApproved: true, gitReviewVerified: true };
    });
    const prepared = await prepareOfflineApply(
      input,
      "reviewed",
      planDigest,
      authority,
    );
    expect(prepared.ok).toBe(true);
    await expect(applyOfflineSync(f.root, prepared.receipt)).resolves.toEqual({
      ok: false,
      code: "TX_REVALIDATE",
    });
    expect(captureCandidate).toHaveBeenCalledTimes(4);
    // Core leaves its empty transaction directory and ignore marker on refusal.
    const bookkeeping = new Set([
      ".cache",
      ".cache/frontspan-transactions",
      ".cache/frontspan-transactions/.gitignore",
    ]);
    expect(
      (await snapshot(f.root)).filter(([path]) => !bookkeeping.has(path)),
    ).toEqual(before);
  }));

it("does not accept an identical plan as authority in another project or a lower-level receipt", async () => {
  await withWorkflowFixture("compatible", async (a) =>
    withWorkflowFixture("compatible", async (b) => {
      const original = await runOfflineSync(a);
      const copy = await runOfflineSync(b);
      expect(copy.planDigest).toBe(original.planDigest);
      const allowedRoot = await realpath(a.root);
      const before = await snapshot(b.root);
      const outcome = await prepareOfflineApply(
        b,
        "compatible",
        original.planDigest,
        ({ projectRoot, planDigest }) => ({
          compatibleOptIn:
            projectRoot === allowedRoot && planDigest === original.planDigest,
        }),
      );
      expect(outcome).toEqual({ ok: false, reason: "not-authorized" });
      const { prepareReviewedSync } =
        await import("../../src/sync/live-transaction.js");
      const lowLevel = await prepareReviewedSync(
        b.root,
        b.options,
        copy.planDigest,
        async () => ({
          baseline: await b.captureBaseline(),
          next: await b.captureCandidate(),
        }),
      );
      expect(lowLevel.ok).toBe(true);
      expect(await applyOfflineSync(b.root, lowLevel.receipt)).toEqual({
        ok: false,
        reason: "not-authorized",
      });
      expect(await snapshot(b.root)).toEqual(before);
    }),
  );
});

it("does not adopt a missing baseline or substitute unprovisioned snapshot bytes", () =>
  withWorkflowFixture("compatible", async (f) => {
    await rm(f.at(f.next.snapshotPath));
    expect(
      await runOfflineSync({ ...f, captureCandidate: () => f.next }),
    ).toEqual({ ok: false, reason: "invalid-transition" });
    await rm(f.at(oldLockPath));
    expect(
      await checkOfflineSync({ ...f, captureBaseline: () => f.baseline }),
    ).toEqual({ ok: false, reason: "invalid-baseline" });
    await expect(lstat(f.at(".cache"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  }));

it("rejects new previews from replay inputs pinned to an older effective config or policy", () =>
  withWorkflowFixture("compatible", async (f) => {
    const file = f.at("frontspan.config.json");
    const good = await runOfflineSync(f);
    expect(good.ok).toBe(true);
    const authored = JSON.parse(await readFile(file, "utf8"));
    await writeFile(
      file,
      JSON.stringify({ ...authored, defaults: { timeoutMs: 6400 } }),
    );
    const before = await snapshot(f.root);
    expect(await checkOfflineSync(f)).toEqual({
      ok: false,
      reason: "invalid-baseline",
    });
    expect(await runOfflineSync(f)).toEqual({
      ok: false,
      reason: "invalid-transition",
    });
    expect(
      await prepareOfflineApply(f, "compatible", good.planDigest, () => ({
        compatibleOptIn: true,
      })),
    ).toEqual({ ok: false, reason: "invalid-transition" });
    expect(await snapshot(f.root)).toEqual(before);
  }));

it("rejects blank project roots instead of selecting the working directory", () =>
  withWorkflowFixture("compatible", async (f) => {
    const { openSyncObservation } =
      await import("../../src/sync/local-observation.mjs");
    await expect(openSyncObservation("")).rejects.toThrow(
      "explicit project root",
    );
    await expect(openSyncObservation("  ")).rejects.toThrow(
      "explicit project root",
    );
    expect(await checkOfflineSync({ ...f, root: "" })).toEqual({
      ok: false,
      reason: "invalid-baseline",
    });
  }));
