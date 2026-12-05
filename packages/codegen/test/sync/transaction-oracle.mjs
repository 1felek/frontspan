import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { fork } from "node:child_process";
import { on, once } from "node:events";
import { clearTimeout, setTimeout } from "node:timers";
import { path, snapshot, text } from "./ownership-fixture.mjs";

const cache = ".cache";
const store = cache + "/frontspan-transactions";
const isStore = (file) => file === store || file.startsWith(store + "/");

export const mixedImages = Object.freeze([
  Object.freeze({ path: path.add, before: null, after: text.add }),
  Object.freeze({ path: path.obsolete, before: text.obsolete, after: null }),
  Object.freeze({ path: path.replace, before: text.old, after: text.replace }),
]);

export async function observeTransaction(root) {
  const entries = await snapshot(root);
  return {
    entries,
    cacheParent: entries.find(([file]) => file === cache),
    targets: entries.filter(([file]) => file !== cache && !isStore(file)),
    storage: entries.filter(([file]) => isStore(file)),
  };
}

function exactImage(entries, path, image) {
  const entry = entries.find(([file]) => file === path);
  if (image === null) {
    assert.equal(entry, undefined, path + ": expected no entry");
  } else {
    assert.equal(entry?.[6], "file", path + ": expected regular file");
    assert.deepEqual(entry[7], Buffer.from(image), path + ": exact bytes");
  }
}

function controlEntries(entries, touched) {
  return entries
    .filter(([file]) => !touched.has(file))
    .map((entry) => {
      // Entrant mutations change parent timestamps. Keep identity and mode
      // checks on the directory itself, and exact metadata on its controls.
      if (
        entry[6] === "directory" &&
        [...touched].some((file) => file.startsWith(entry[0] + "/"))
      ) {
        return [...entry.slice(0, 4), "directory"];
      }
      return entry;
    });
}

/**
 * Model a quiescent cut from independently scheduled operations, never from
 * a writer result. `applied` and `restored` list fixture paths, not journal states.
 */
export function assertTargetCut(
  initial,
  current,
  {
    images = mixedImages,
    baseline,
    applied = [],
    restored = [],
    lock = "old",
    rollbackFrom,
  },
) {
  const ordered = images.map(({ path }) => path);
  const forward = (prefix, lockState) => {
    assert.deepEqual(
      prefix,
      ordered.slice(0, prefix.length),
      "not an ordered operation prefix",
    );
    assert.ok(
      lockState === "old" || lockState === "next",
      "unknown lock state",
    );
    if (lockState === "next")
      assert.equal(
        prefix.length,
        images.length,
        "baseline cannot land before artifacts",
      );
    return lockState === "next" ? [...prefix, path.baseline] : prefix;
  };
  const active = forward(applied, lock);
  if (rollbackFrom) {
    const original = forward(rollbackFrom.applied, rollbackFrom.lock);
    assert.deepEqual(
      restored,
      original.toReversed().slice(0, restored.length),
      "not a reversed prefix of the original operations",
    );
    assert.deepEqual(
      active,
      original.slice(0, original.length - restored.length),
      "rollback cut does not match original operations",
    );
  } else {
    assert.deepEqual(restored, [], "rollback requires an original forward cut");
  }
  const touched = new Set([...active, ...restored]);
  for (const image of images) {
    exactImage(
      current.targets,
      image.path,
      applied.includes(image.path) ? image.after : image.before,
    );
  }
  exactImage(current.targets, path.baseline, baseline[lock]);
  assert.deepEqual(
    controlEntries(current.targets, touched),
    controlEntries(initial.targets, touched),
    "unrelated or verify-only entries changed",
  );
}

/** Check after a verified commit that cleanup removes only the named scratch. */
export function assertCleanupOnly(committed, cleaned, removed) {
  const removable = new Set(removed);
  assert.ok(
    removed.every((file) => file !== store && isStore(file)),
    "cleanup expectation must name private storage entries",
  );
  assert.deepEqual(
    cleaned.targets,
    committed.targets,
    "cleanup changed committed targets or controls",
  );
  const parentIdentity = (entry) =>
    entry?.[6] === "directory" ? [...entry.slice(0, 4), entry[6]] : entry;
  assert.deepEqual(
    parentIdentity(cleaned.cacheParent),
    parentIdentity(committed.cacheParent),
    "cleanup changed the cache parent",
  );
  for (const file of removable) {
    assert.ok(
      committed.storage.some(([entry]) => entry === file),
      "expected cleanup entry did not exist",
    );
  }
  for (const file of removable) {
    assert.ok(
      !cleaned.storage.some(([entry]) => entry === file),
      "cleanup entry remains",
    );
  }
  assert.deepEqual(
    controlEntries(cleaned.storage, removable),
    controlEntries(committed.storage, removable),
    "cleanup changed unexpected storage evidence",
  );
}

function bounded(promise, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + " timed out")), 5_000);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * IPC barrier for a test child stopped at a cooperating filesystem boundary.
 * There is no default writer, fault hook in shipped code, or delay-based cut.
 */
export async function withCutChild(module, args, use) {
  const child = fork(module, args, {
    execArgv: [],
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const received = on(child, "message", { close: ["exit"] });
  const exit = once(child, "exit");
  let pending;
  let waiting = false;
  try {
    return await use({
      async waitFor(cut) {
        assert.ok(
          pending === undefined && !waiting,
          "a cut is already pending",
        );
        waiting = true;
        try {
          const next = await bounded(received.next(), "cut " + cut);
          assert.equal(next.done, false, "child exited before " + cut);
          const [message] = next.value;
          assert.equal(message?.cut, cut, "unexpected cut order");
          pending = cut;
          return message;
        } finally {
          waiting = false;
        }
      },
      async resume(cut) {
        assert.ok(
          pending !== undefined && pending === cut,
          "cannot release an unobserved cut",
        );
        pending = undefined;
        await bounded(
          new Promise((resolve, reject) =>
            child.send({ resume: cut }, (error) =>
              error ? reject(error) : resolve(),
            ),
          ),
          "resume " + cut,
        );
      },
      async interrupt() {
        assert.ok(
          pending !== undefined,
          "cannot interrupt at an unobserved cut",
        );
        pending = undefined;
        assert.ok(child.kill("SIGKILL"), "child already gone");
        assert.deepEqual(await bounded(exit, "interrupted child exit"), [
          null,
          "SIGKILL",
        ]);
      },
      async finish() {
        assert.ok(
          pending === undefined && !waiting,
          "cannot finish while a cut is pending",
        );
        assert.deepEqual(await bounded(exit, "child exit"), [0, null]);
      },
    });
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    await bounded(exit, "child cleanup");
    await received.return();
  }
}
