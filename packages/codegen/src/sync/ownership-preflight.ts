import type { Outcome } from "../internal/contracts.js";
import { sha256 } from "../internal/digest.mjs";
import {
  fold,
  Problems,
  safeGeneratedPath,
  sortedSet,
} from "../internal/validation.js";
import { canonicalJson } from "../plan/canonical.js";
import {
  artifactPin,
  baselineLockPath,
  parseBaselineLock,
  withinGeneratedRoot,
  type ArtifactPin,
} from "./baseline-lock.js";
import {
  regeneratePinned,
  type Replay,
  type ReplaySettings,
} from "./regenerate.js";
import { byteDigest } from "./snapshot-bytes.mjs";

type ReplayInput = Readonly<{
  lockBytes: Uint8Array;
  snapshots: ReadonlyMap<string, Uint8Array>;
  settings: ReplaySettings;
}>;
type PreflightInput = Readonly<{ baseline: ReplayInput; next: ReplayInput }>;

type ArtifactTransition = Readonly<{
  path: string;
  old: ArtifactPin | null;
  next: ArtifactPin | null;
}>;

type SyncTransition = Readonly<{
  generatedRoot: string;
  artifacts: readonly ArtifactTransition[];
  // Fixed tracked baseline, separate from artifact rows. If changed it goes last.
  lock: Readonly<{ oldDigest: string; nextDigest: string }>;
}>;
type NextBytes = Readonly<{
  artifacts: Readonly<Record<string, string>>;
  baseline: string;
}>;

type Observation =
  | Readonly<{ kind: "file"; bytes: Uint8Array }>
  | Readonly<{ kind: "absent" | "blocked" }>;

/** Non-mutating seam only; no Core adapter, coordination, or write authority. */
export interface SyncTransactionPort {
  // Absent means no entry, not a failed read, symlink, portable alias, or nonregular entry.
  // File observations must also exclude hard-linked files and unsafe ancestors.
  observe(path: string): Promise<Observation>;
  // Accept a complete proposal for recording only. Not an apply or recovery hook.
  record(transition: SyncTransition, next: NextBytes): void | Promise<void>;
}

const messages = {
  SYNC_TRANSITION_EVIDENCE:
    "Transition evidence does not match the verified locks and finalized artifacts.",
  SYNC_TRANSITION_PATH:
    "The manifest union has an unsafe, conflicting, or out-of-root path.",
  SYNC_TRANSITION_STATE:
    "The observed baseline or artifact state does not match the expected state.",
  SYNC_TRANSITION_RECORD: "The non-mutating transition could not be recorded.",
  SYNC_TRANSITION_OBSERVATION: "The transition could not be observed safely.",
} as const;

function fail(code: keyof typeof messages): Outcome<never> {
  const problems = new Problems();
  problems.report(code, messages[code]);
  return problems.failure();
}

function safeUnion(paths: readonly string[], root: string): boolean {
  if (!safeGeneratedPath(root)) return false;
  const folded = new Set(paths.map(fold));
  if (folded.size !== paths.length) return false;
  return paths.every((path) => {
    if (!withinGeneratedRoot(path, root)) return false;
    const key = fold(path);
    for (
      let slash = key.indexOf("/");
      slash !== -1;
      slash = key.indexOf("/", slash + 1)
    ) {
      if (folded.has(key.slice(0, slash))) return false;
    }
    return true;
  });
}

function freezePin(pin: ArtifactPin): ArtifactPin {
  for (const owner of pin.owners) Object.freeze(owner);
  Object.freeze(pin.owners);
  return Object.freeze(pin);
}

/** Pure replay/transition evidence for composition; not an approved plan or an observed filesystem state. */
export function verifyOwnershipTransition(
  input: PreflightInput,
): Outcome<{ transition: SyncTransition; nextBytes: NextBytes }> {
  const { baseline, next } = input;
  const generatedRoot = baseline.settings.generatedRoot;
  if (generatedRoot !== next.settings.generatedRoot)
    return fail("SYNC_TRANSITION_PATH");

  // Work from the same exact bytes used for replay. Neither a caller-supplied
  // digest nor parsing a lock alone proves the snapshots and manifest agree.
  const oldReplay = regeneratePinned(
    baseline.lockBytes,
    baseline.snapshots,
    baseline.settings,
  );
  if (!oldReplay.ok) return fail("SYNC_TRANSITION_EVIDENCE");
  const nextReplay = regeneratePinned(
    next.lockBytes,
    next.snapshots,
    next.settings,
  );
  if (!nextReplay.ok) return fail("SYNC_TRANSITION_EVIDENCE");
  return verifyReplayedOwnershipTransition({
    baseline: oldReplay.value,
    next: nextReplay.value,
  });
}

type ReplayedPair = Readonly<{ baseline: Replay; next: Replay }>;

export function verifyReplayedOwnershipTransition({
  baseline,
  next,
}: ReplayedPair): Outcome<{
  transition: SyncTransition;
  nextBytes: NextBytes;
}> {
  const generatedRoot = baseline.context.generatedRoot;
  if (generatedRoot !== next.context.generatedRoot)
    return fail("SYNC_TRANSITION_PATH");
  const before = parseBaselineLock(baseline.lockText);
  const nextText = next.lockText;
  const after = parseBaselineLock(nextText);
  if (
    !before.ok ||
    !after.ok ||
    before.value.digest !== baseline.lockDigest ||
    after.value.digest !== next.lockDigest
  ) {
    return fail("SYNC_TRANSITION_EVIDENCE");
  }
  const oldPins = before.value.lock.artifacts;
  const nextPins = after.value.lock.artifacts;
  const paths = sortedSet([...Object.keys(oldPins), ...Object.keys(nextPins)]);
  if (!safeUnion(paths, generatedRoot)) return fail("SYNC_TRANSITION_PATH");

  const images = new Map<string, string>();
  for (const artifact of next.artifacts) {
    const { path, content } = artifact;
    if (
      !Object.hasOwn(nextPins, path) ||
      images.has(path) ||
      !content.isWellFormed() ||
      sha256(content) !== artifact.digest ||
      canonicalJson(artifactPin(artifact)) !== canonicalJson(nextPins[path])
    ) {
      return fail("SYNC_TRANSITION_EVIDENCE");
    }
    images.set(path, content);
  }
  if (images.size !== Object.keys(nextPins).length)
    return fail("SYNC_TRANSITION_EVIDENCE");

  const artifacts = paths.map<ArtifactTransition>((path) =>
    Object.freeze({
      path,
      old: Object.hasOwn(oldPins, path) ? freezePin(oldPins[path]) : null,
      next: Object.hasOwn(nextPins, path) ? freezePin(nextPins[path]) : null,
    }),
  );
  const transition = Object.freeze({
    generatedRoot,
    artifacts: Object.freeze(artifacts),
    lock: Object.freeze({
      oldDigest: before.value.digest,
      nextDigest: after.value.digest,
    }),
  });
  const nextBytes = Object.freeze({
    artifacts: Object.freeze(
      Object.fromEntries(
        paths.flatMap((path) => {
          const text = images.get(path);
          return text === undefined ? [] : [[path, text] as const];
        }),
      ),
    ),
    baseline: nextText,
  });
  return {
    ok: true,
    value: Object.freeze({ transition, nextBytes }),
    diagnostics: [],
  };
}

/** Observations are preflight evidence only; they do not reserve a path or authorize an apply. */
export async function preflightOwnedTransition(
  input: PreflightInput,
  port: SyncTransactionPort,
): Promise<Outcome<SyncTransition>> {
  return observeOwnedTransition(verifyOwnershipTransition(input), port);
}

export function preflightReplayedOwnershipTransition(
  input: ReplayedPair,
  port: SyncTransactionPort,
): Promise<Outcome<SyncTransition>> {
  return observeOwnedTransition(verifyReplayedOwnershipTransition(input), port);
}

async function observeOwnedTransition(
  constructed: ReturnType<typeof verifyReplayedOwnershipTransition>,
  port: SyncTransactionPort,
): Promise<Outcome<SyncTransition>> {
  if (!constructed.ok) return constructed;
  const { transition, nextBytes } = constructed.value;
  try {
    // Read the current lock first; only its eventual replacement must go last.
    const observations = [
      { path: baselineLockPath, expected: transition.lock.oldDigest },
      ...transition.artifacts.map(({ path, old }) => ({
        path,
        expected: old?.digest,
      })),
    ];
    for (const { path, expected } of observations) {
      const actual = await port.observe(path);
      if (
        expected === undefined
          ? actual.kind !== "absent"
          : actual.kind !== "file" || byteDigest(actual.bytes) !== expected
      ) {
        return fail("SYNC_TRANSITION_STATE");
      }
    }
  } catch {
    return fail("SYNC_TRANSITION_OBSERVATION");
  }
  try {
    await port.record(transition, nextBytes);
  } catch {
    return fail("SYNC_TRANSITION_RECORD");
  }
  return { ok: true, value: transition, diagnostics: [] };
}
