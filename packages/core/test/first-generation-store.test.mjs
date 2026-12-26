import { expect, test } from "vitest";
import { validateFirstGenerationStoreListing } from "../src/sync-journal.mjs";

const entry = (name, file = true) => ({ name, isFile: () => file });
const lock = entry("project.lock");
const ignore = entry(".gitignore");
async function* listing(...entries) {
  yield* entries;
}

test.each([
  ["foreign.sync", "pending.recover"],
  ["pending.recover", "foreign.sync"],
])("only transition prioritizes a recovery guard: %s then %s", async (a, b) => {
  for (const state of ["transition", "idle", "locked"]) {
    await expect(
      validateFirstGenerationStoreListing(listing(entry(a), entry(b)), state),
    ).rejects.toMatchObject({
      code: state === "transition" ? "TX_BUSY" : "TX_MANUAL",
    });
  }
});

test("the idle shape permits an empty store or its ignore marker, never a mutex", async () => {
  await expect(
    validateFirstGenerationStoreListing(listing(), "idle"),
  ).resolves.toBe(false);
  await expect(
    validateFirstGenerationStoreListing(listing(ignore), "idle"),
  ).resolves.toBe(true);
  await expect(
    validateFirstGenerationStoreListing(listing(ignore, lock), "idle"),
  ).rejects.toMatchObject({ code: "TX_BUSY" });
});

test("the locked shape requires exactly both expected regular entries", async () => {
  await expect(
    validateFirstGenerationStoreListing(listing(lock, ignore), "locked"),
  ).resolves.toBe(true);
  for (const entries of [
    [],
    [ignore],
    [lock],
    [lock, lock, ignore],
    [ignore, entry("project.lock", false)],
    [lock, entry(".gitignore", false)],
  ]) {
    await expect(
      validateFirstGenerationStoreListing(listing(...entries), "locked"),
    ).rejects.toMatchObject({ code: "TX_MANUAL" });
  }
});

test.each([
  "pending.recover",
  "pending.stage",
  "pending.sync",
  "pending.first-generation",
  "pending.decision-stage",
  "PROJECT.LOCK",
  "unknown",
])("both shapes refuse unexpected entry %s", async (name) => {
  const pending = entry(name);
  await expect(
    validateFirstGenerationStoreListing(listing(ignore, pending), "idle"),
  ).rejects.toMatchObject({ code: "TX_MANUAL" });
  await expect(
    validateFirstGenerationStoreListing(
      listing(lock, ignore, pending),
      "locked",
    ),
  ).rejects.toMatchObject({ code: "TX_MANUAL" });
});
