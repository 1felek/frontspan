import { rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { URL } from "node:url";
import { expect, it } from "vitest";
import {
  create,
  path,
  scenario,
  snapshot,
  text,
  withProject,
} from "./ownership-fixture.mjs";
import {
  assertCleanupOnly,
  assertTargetCut,
  mixedImages,
  observeTransaction,
  withCutChild,
} from "./transaction-oracle.mjs";

const child = new URL("./transaction-oracle-child.mjs", import.meta.url);
const applied = mixedImages.map(({ path }) => path);
const store = ".cache/frontspan-transactions";
const stage = store + "/oracle-stage";
const mark = store + "/oracle-marker";
const expectedLock = (fixture) => ({
  old: fixture.baselineText,
  next: fixture.nextText,
});

// These arrange known file observations. They are not implementations of an
// apply/rollback algorithm and do not encode a Core journal or receipt.
async function arrange(root, image, side) {
  const file = join(root, image.path);
  if (image[side] === null) await unlink(file);
  else await writeFile(file, image[side]);
}

it("observes every mixed artifact cut, baseline last and stable committed targets during scratch cleanup", async () => {
  const fixture = scenario();
  const baseline = expectedLock(fixture);
  await withProject(fixture, async ({ root, control }) => {
    const initial = await observeTransaction(root);
    const outside = await snapshot(control);
    expect(initial.storage).toEqual([]);
    await create(root, stage, "synthetic staging observation\n");
    await create(root, mark, "unrelated storage control\n");
    assertTargetCut(initial, await observeTransaction(root), { baseline });
    for (const [index, image] of mixedImages.entries()) {
      await arrange(root, image, "after");
      assertTargetCut(initial, await observeTransaction(root), {
        applied: applied.slice(0, index + 1),
        baseline,
      });
    }
    await writeFile(join(root, path.baseline), fixture.nextText);
    const committed = await observeTransaction(root);
    assertTargetCut(initial, committed, { applied, baseline, lock: "next" });
    expect(() =>
      assertTargetCut(initial, committed, {
        applied: applied.slice(0, 2),
        baseline,
        lock: "next",
      }),
    ).toThrow("baseline cannot land before artifacts");
    await unlink(join(root, stage));
    const cleaned = await observeTransaction(root);
    assertCleanupOnly(committed, cleaned, [stage]);
    const wrongParent = [...cleaned.cacheParent];
    wrongParent[2] += 1n;
    expect(() =>
      assertCleanupOnly(committed, { ...cleaned, cacheParent: wrongParent }, [
        stage,
      ]),
    ).toThrow("cleanup changed the cache parent");
    expect(() => assertCleanupOnly(committed, cleaned, [mark])).toThrow(
      "cleanup entry remains",
    );
    expect(await snapshot(control)).toEqual(outside);
  });
});

it("observes owner-only baseline transition without any artifact identity change", async () => {
  const fixture = scenario({ variant: "owner-only" });
  await withProject(fixture, async ({ root }) => {
    const initial = await observeTransaction(root);
    const baseline = expectedLock(fixture);
    assertTargetCut(initial, initial, { baseline, images: [] });
    expect(baseline.old).not.toEqual(baseline.next);
    await writeFile(join(root, path.baseline), fixture.nextText);
    const recorded = await observeTransaction(root);
    assertTargetCut(initial, recorded, { baseline, images: [], lock: "next" });
    await writeFile(join(root, path.shared), text.shared);
    const rewritten = await observeTransaction(root);
    expect(() =>
      assertTargetCut(initial, rewritten, {
        baseline,
        images: [],
        lock: "next",
      }),
    ).toThrow("verify-only entries changed");
  });
});

it("distinguishes exact rollback bytes from an independently reappeared same-byte entry", async () => {
  const fixture = scenario();
  await withProject(fixture, async ({ root, control }) => {
    const initial = await observeTransaction(root);
    const baseline = expectedLock(fixture);
    // Stage an editor's separate inode before the unlink, so reuse of the old
    // inode cannot make this same-content case a vacuous identity check.
    await create(control, "editor.ts", text.obsolete);
    for (const image of mixedImages) await arrange(root, image, "after");
    const cut = await observeTransaction(root);
    assertTargetCut(initial, cut, { applied, baseline });
    await rename(join(control, "editor.ts"), join(root, path.obsolete));
    const reappeared = await observeTransaction(root);
    expect(() =>
      assertTargetCut(initial, reappeared, { applied, baseline }),
    ).toThrow("expected no entry");
    const entry = (view) =>
      view.targets.find(([name]) => name === path.obsolete);
    expect(entry(reappeared)[2]).not.toBe(entry(initial)[2]);
    expect(entry(reappeared)[7]).toEqual(entry(initial)[7]);
    expect((await observeTransaction(root)).entries).toEqual(
      reappeared.entries,
    );
  });
});

it("observes reverse rollback cuts before the final before-image", async () => {
  const fixture = scenario();
  await withProject(fixture, async ({ root }) => {
    const initial = await observeTransaction(root);
    const baseline = expectedLock(fixture);
    for (const image of mixedImages) await arrange(root, image, "after");
    await writeFile(join(root, path.baseline), fixture.nextText);
    assertTargetCut(initial, await observeTransaction(root), {
      applied,
      baseline,
      lock: "next",
    });
    await writeFile(join(root, path.baseline), fixture.baselineText);
    const restored = [path.baseline];
    const rollbackFrom = { applied, lock: "next" };
    const partial = await observeTransaction(root);
    assertTargetCut(initial, partial, {
      applied,
      restored,
      baseline,
      rollbackFrom,
    });
    expect(() =>
      assertTargetCut(initial, partial, { applied, restored, baseline }),
    ).toThrow("requires an original forward cut");
    expect(() =>
      assertTargetCut(initial, partial, {
        applied: applied.slice(0, 2),
        restored: [path.replace, path.baseline],
        baseline,
        rollbackFrom,
      }),
    ).toThrow("not a reversed prefix");
    for (const image of mixedImages.toReversed()) {
      await arrange(root, image, "before");
      restored.push(image.path);
      assertTargetCut(initial, await observeTransaction(root), {
        applied: applied.slice(0, applied.length - restored.length + 1),
        restored,
        baseline,
        rollbackFrom,
      });
    }
  });
});

it("detects changes across snapshots for the future contention assertions", async () => {
  await withProject(scenario(), async ({ root }) => {
    // Placeholder bytes only; the actual contenders must be Core adapters.
    await create(root, stage, "holder evidence\n");
    const held = await observeTransaction(root);
    const whileHeld = await observeTransaction(root);
    expect(whileHeld.entries).toEqual(held.entries);
    await writeFile(join(root, path.outside), text.divergent);
    const diverged = await observeTransaction(root);
    expect(diverged.entries).not.toEqual(held.entries);
    expect(diverged.storage).toEqual(held.storage);
  });
});

it("pauses and interrupts a real child at ordered IPC cuts without sleeps", async () => {
  await withCutChild(child, ["stage", "artifact"], async (worker) => {
    await expect(worker.resume("stage")).rejects.toThrow("unobserved cut");
    await expect(worker.interrupt()).rejects.toThrow("unobserved cut");
    await worker.waitFor("stage");
    await expect(worker.waitFor("artifact")).rejects.toThrow("already pending");
    await expect(worker.finish()).rejects.toThrow("cut is pending");
    await worker.resume("stage");
    await worker.waitFor("artifact");
    await worker.interrupt();
  });
});

it("allows a test child to finish only after the parent releases the final cut", async () => {
  await withCutChild(child, ["commit"], async (worker) => {
    await worker.waitFor("commit");
    await worker.resume("commit");
    await worker.finish();
  });
});
