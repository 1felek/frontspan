import { expect, it, vi } from "vitest";
import { finalizeArtifacts } from "../../src/artifacts/index.js";
import { planGeneration } from "../../src/plan/index.js";
import { artifactPin } from "../../src/sync/baseline-lock.js";
import {
  preflightOwnedTransition,
  verifyOwnershipTransition,
} from "../../src/sync/ownership-preflight.js";
import {
  generationInputDigest,
  regeneratePinned,
} from "../../src/sync/regenerate.js";
import { verifySnapshot } from "../../src/sync/snapshot.js";
import { emitTypeArtifacts } from "../../src/types/index.js";
import {
  path,
  recordingPort,
  snapshot,
  withProject,
} from "./ownership-fixture.mjs";
import { bytes, digest, fixture, pass, resource } from "./snapshot-fixture.mjs";

it("preflights actual replay evidence with role-bound settings and identical artifact bytes", async () => {
  const baseSettings = {
    profile: { mode: "types" },
    policyDigest: digest("known policy"),
    generatedRoot: "src/generated",
    toolchain: {
      frontspan: "0.0.0",
      parser: "1.18.1",
      emitter: "0.0.0",
      formatter: "3.10.1",
    },
  };
  function pinned(raw, config) {
    const settings = { ...baseSettings, configDigest: digest(config) };
    const source = fixture();
    source.source.documentDigest = digest(raw);
    const snapshot = bytes(source);
    const checked = pass(verifySnapshot(resource, snapshot));
    const input = {
      ir: checked.selectedIR,
      generatedRoot: settings.generatedRoot,
    };
    const plan = pass(planGeneration(input));
    const artifacts = pass(
      finalizeArtifacts(plan, pass(emitTypeArtifacts(input, plan))),
    );
    const lockBytes = bytes({
      lockVersion: 1,
      irVersion: 1,
      configSchemaVersion: 1,
      toolchain: settings.toolchain,
      policyDigest: settings.policyDigest,
      generationInputDigest: generationInputDigest(settings, plan),
      resources: { [resource]: checked.resourcePin },
      endpoints: checked.endpointPins,
      artifacts: Object.fromEntries(
        artifacts.map((artifact) => [artifact.path, artifactPin(artifact)]),
      ),
    });
    const snapshots = new Map([[resource, snapshot]]);
    return {
      input: { lockBytes, snapshots, settings },
      text: lockBytes.toString("utf8"),
      replay: pass(regeneratePinned(lockBytes, snapshots, settings)),
    };
  }
  const baseline = pinned("raw before", "baseline settings");
  const next = pinned("raw after", "candidate settings");
  expect(baseline.replay.artifacts.length).toBeGreaterThan(0);
  expect(baseline.replay.artifacts).toEqual(next.replay.artifacts);
  const rejected = { observe: vi.fn(), record: vi.fn() };
  for (const [changed, code] of [
    [{ snapshots: new Map(), replay: next.replay }, "SYNC_TRANSITION_EVIDENCE"],
    [{ snapshots: baseline.input.snapshots }, "SYNC_TRANSITION_EVIDENCE"],
    [{ settings: baseline.input.settings }, "SYNC_TRANSITION_EVIDENCE"],
    [
      { settings: { ...next.input.settings, generatedRoot: "src" } },
      "SYNC_TRANSITION_PATH",
    ],
  ]) {
    const outcome = await preflightOwnedTransition(
      { baseline: baseline.input, next: { ...next.input, ...changed } },
      rejected,
    );
    expect(outcome).toMatchObject({ ok: false, diagnostics: [{ code }] });
  }
  expect(rejected.observe).not.toHaveBeenCalled();
  expect(rejected.record).not.toHaveBeenCalled();
  const inputs = { baseline: baseline.input, next: next.input };
  const verified = pass(verifyOwnershipTransition(inputs));
  expect(Object.isFrozen(verified)).toBe(true);
  await withProject(
    { baselineText: baseline.text, old: baseline.replay.artifacts },
    async ({ root }) => {
      const before = await snapshot(root);
      const port = recordingPort(root);
      const transition = pass(
        await preflightOwnedTransition(inputs, {
          ...port,
          observe(file) {
            for (const side of [inputs.baseline, inputs.next]) {
              side.lockBytes.fill(0);
              for (const bytes of side.snapshots.values()) bytes.fill(0);
              side.snapshots.clear();
            }
            return port.observe(file);
          },
        }),
      );
      expect(transition).toEqual(verified.transition);
      expect(port.reads).toEqual([
        path.baseline,
        ...baseline.replay.artifacts.map((artifact) => artifact.path).sort(),
      ]);
      expect(
        transition.artifacts.every(
          ({ old, next }) => old?.digest === next?.digest,
        ),
      ).toBe(true);
      expect(transition.lock).toEqual({
        oldDigest: digest(baseline.text),
        nextDigest: digest(next.text),
      });
      expect(port.recorded).toEqual([
        {
          transition,
          nextBytes: {
            artifacts: Object.fromEntries(
              next.replay.artifacts.map(({ path, content }) => [path, content]),
            ),
            baseline: next.text,
          },
        },
      ]);
      expect(port.recorded).toEqual([verified]);
      expect(await snapshot(root)).toEqual(before);
    },
  );
});
