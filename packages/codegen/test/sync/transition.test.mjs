import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { expect, it } from "vitest";
import { finalizeArtifacts } from "../../src/artifacts/index.js";
import { planGeneration } from "../../src/plan/index.js";
import { renderQueryGeneration } from "../../src/query/index.js";
import {
  renderSchemaGeneration,
  renderValidatedServiceGeneration,
} from "../../src/schemas/generate.js";
import { directOperationDigest } from "../../src/services/admission.js";
import { renderServiceGeneration } from "../../src/services/generate.js";
import { observePublicSurface } from "../../src/sync/public-surface.js";
import { verifySnapshot } from "../../src/sync/snapshot.js";
import {
  previewSyncTransition,
  syncTransitionDigest,
} from "../../src/sync/transition.js";
import { emitTypeArtifacts } from "../../src/types/index.js";
import {
  bytes,
  canonical,
  hash,
  fixture,
  path,
  recursiveCandidate,
  resource,
} from "./diff-fixture.mjs";
import {
  fixture as single,
  endpoint,
  op,
  resource as singleResource,
  pass,
} from "./snapshot-fixture.mjs";

function replayFixture({ snapshot }, mode = "types", id = resource) {
  const snapshotBytes = bytes(snapshot);
  const snapshotView = pass(verifySnapshot(id, snapshotBytes));
  const generatedRoot = "src/generated";
  const configDigest = hash("effective config and exact presets");
  const policyDigest = hash("effective policy");
  const toolchain = {
    frontspan: "0.0.0",
    parser: "1.18.1",
    emitter: "0.0.0",
    formatter: "3.10.1",
  };
  const input = { ir: snapshotView.selectedIR, generatedRoot };
  const plan = pass(planGeneration(input));
  let rendered;
  let profile;
  if (mode === "types") {
    profile = { mode };
    rendered = {
      plan,
      artifacts: pass(
        finalizeArtifacts(plan, pass(emitTypeArtifacts(input, plan))),
      ),
    };
  } else if (mode === "schemas") {
    profile = { mode };
    rendered = pass(renderSchemaGeneration(input));
  } else {
    const authority = {
      policyDigest,
      admissions: new Map([
        [
          endpoint,
          {
            access: "public-direct",
            inputDigest: plan.inputDigest,
            operationDigest: directOperationDigest(
              input.ir,
              input.ir.endpoints[endpoint],
            ),
            policyRef: endpoint,
            policyDigest,
            source: {
              resourceId: id,
              operationId: op,
              method: "GET",
              path: "/items",
              swaggerBasePath: "/",
            },
            mandatoryChecks: "input-and-json-data",
          },
        ],
      ]),
    };
    if (mode === "query") {
      const selections = [{ endpointId: endpoint, keySafeParameters: [] }];
      profile = { mode, authority, selections };
      rendered = pass(renderQueryGeneration(input, selections, authority));
    } else {
      const endpointIds = [endpoint];
      profile = { mode, authority, endpointIds };
      rendered = pass(
        (mode === "services"
          ? renderServiceGeneration
          : renderValidatedServiceGeneration)(input, endpointIds, authority),
      );
    }
  }
  const lock = {
    lockVersion: 1,
    irVersion: 1,
    configSchemaVersion: 1,
    toolchain,
    policyDigest,
    generationInputDigest: hash(
      canonical({
        version: 1,
        generatedRoot,
        policyDigest,
        configDigest,
        toolchain,
        planInputDigest: rendered.plan.inputDigest,
      }),
    ),
    resources: { [id]: snapshotView.resourcePin },
    endpoints: snapshotView.endpointPins,
    artifacts: Object.fromEntries(
      rendered.artifacts.map(({ path, kind, owners, content }) => [
        path,
        {
          kind,
          owners: [...owners].sort(([a, x], [b, y]) =>
            a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0,
          ),
          digest: hash(content),
        },
      ]),
    ),
  };
  return {
    lock,
    artifacts: rendered.artifacts,
    plan: rendered.plan,
    side: {
      lockBytes: bytes(lock),
      snapshots: new Map([[id, snapshotBytes]]),
      settings: {
        generatedRoot,
        configDigest,
        policyDigest,
        toolchain,
        profile,
      },
    },
  };
}

const baseConfigRevision = hash("role-bound Core revision");
const bad = { classification: "invalid", usablePlan: false };

it.each(["types", "schemas", "services", "validated-services", "query"])(
  "observes and previews the actual finalized %s profile",
  (mode) => {
    const { side, artifacts, plan } = replayFixture(
      { snapshot: single() },
      mode,
      singleResource,
    );
    const observed = [...observePublicSurface(artifacts).values()];
    expect(
      observed.some(
        ({ path: file, name }) => file === path("index") && name === "catalog",
      ),
    ).toBe(true);
    expect(
      observed.some(
        ({ path: file, name }) =>
          file === path("catalog/index") && name === "ReadItemsData",
      ),
    ).toBe(true);
    if (mode === "query") {
      const internal = plan.symbols.find(
        ({ role }) => role === "query-scope-internal",
      );
      expect(internal).toBeDefined();
      expect(
        observed.some(
          ({ name }) => name.split(".").at(-1) === internal.exportName,
        ),
      ).toBe(false);
    }
    expect(
      previewSyncTransition({ baseConfigRevision, old: side, next: side }),
    ).toMatchObject({
      classification: "metadata-only",
      plan: { changes: [], impact: { artifacts: [], endpoints: [] } },
    });
  },
);

it("binds verified replay, redacted comparison and the complete pin union to one digest", () => {
  const old = replayFixture(fixture());
  const next = replayFixture(recursiveCandidate());
  const preview = previewSyncTransition({
    baseConfigRevision,
    old: old.side,
    next: next.side,
  });
  expect(preview).toMatchObject({
    classification: "breaking",
    plan: {
      kind: "frontspan.sync-plan",
      version: 1,
      baseConfigRevision,
      generation: { generationInputDigest: next.lock.generationInputDigest },
      impact: { endpoints: ["catalog.read", "library.save"] },
      candidateSnapshots: [
        {
          resourceId: resource,
          snapshotDigest: next.lock.resources[resource].snapshotDigest,
        },
      ],
      lock: {
        oldDigest: hash(old.side.lockBytes),
        nextDigest: hash(next.side.lockBytes),
      },
    },
  });
  expect(preview.plan.artifacts).toEqual(
    Object.keys(old.lock.artifacts)
      .sort()
      .map((path) => ({
        path,
        old: old.lock.artifacts[path],
        next: next.lock.artifacts[path],
      })),
  );
  const root = preview.artifactDeltas.find(
    ({ path: file }) => file === path("index"),
  );
  expect(root.bytesChanged).toBe(false);
  expect(preview.plan.impact.artifacts).toContain(path("index"));
  expect(preview.planDigest).toBe(hash(canonical(preview.plan)));
  expect(preview.planDigest).not.toBe(hash(bytes(preview.plan)));
  expect(JSON.stringify(preview)).not.toMatch(/draft|live|\/trees/u);
  expect(
    previewSyncTransition({
      baseConfigRevision: hash("other Core prestate"),
      old: old.side,
      next: next.side,
    }).planDigest,
  ).not.toBe(preview.planDigest);
  expect(
    previewSyncTransition({
      baseConfigRevision,
      old: next.side,
      next: old.side,
    }).planDigest,
  ).not.toBe(preview.planDigest);
});

it("returns no plan for missing snapshots, forged pins, bad revisions or mismatched settings", () => {
  const { side, lock } = replayFixture(fixture());
  const preview = (next) =>
    previewSyncTransition({ baseConfigRevision, old: side, next });
  expect(preview({ ...side, snapshots: new Map() })).toEqual(bad);
  expect(preview({ ...side, lockBytes: undefined })).toEqual(bad);
  expect(
    preview({
      ...side,
      settings: { ...side.settings, policyDigest: hash("unverified policy") },
    }),
  ).toEqual(bad);
  expect(
    preview({
      ...side,
      settings: { ...side.settings, configDigest: hash("other presets") },
    }),
  ).toEqual(bad);
  lock.artifacts[path("index")].digest = hash("forged final bytes");
  expect(preview({ ...side, lockBytes: bytes(lock) })).toEqual(bad);
  expect(
    previewSyncTransition({ baseConfigRevision: "", old: side, next: side }),
  ).toEqual(bad);
});

it("matches A's independently reviewed canonical v1 known answer and negative controls", () => {
  const text = readFileSync(
    new URL("./transition-v1.canonical.txt", import.meta.url),
    "utf8",
  );
  const plan = JSON.parse(text);
  const expected =
    "sha256:cae9aaad85efc77c131aafef31db9aafc8bf035682139d212eff413c7f45fb71";
  expect(hash(text)).toBe(expected);
  expect(syncTransitionDigest(plan)).toBe(expected);
  expect(hash(text + "\n")).not.toBe(expected);
  expect(
    syncTransitionDigest({
      ...plan,
      lock: {
        oldDigest: plan.lock.nextDigest,
        nextDigest: plan.lock.oldDigest,
      },
    }),
  ).not.toBe(expected);
  expect(
    syncTransitionDigest({
      ...plan,
      artifacts: plan.artifacts.filter(
        ({ path: file }) => file !== path("shared/types"),
      ),
    }),
  ).not.toBe(expected);
  const shared = plan.artifacts.find(
    ({ path: file }) => file === path("shared/types"),
  );
  shared.next.owners = shared.old.owners;
  expect(syncTransitionDigest(plan)).not.toBe(expected);
});
