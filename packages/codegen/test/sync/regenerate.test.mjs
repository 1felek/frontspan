import { Buffer } from "node:buffer";
import { expect, it, vi } from "vitest";
import { finalizeArtifacts } from "../../src/artifacts/index.js";
import {
  addSchemaArtifacts,
  planSchemaGeneration,
} from "../../src/plan/schemas.js";
import {
  generateSchemas,
  generateValidatedDirectServices,
} from "../../src/schemas/generate.js";
import { planDirectServices, planGeneration } from "../../src/plan/index.js";
import {
  generateQueryHelpers,
  renderQueryGeneration,
} from "../../src/query/index.js";
import { directOperationDigest } from "../../src/services/admission.js";
import { generateDirectServices } from "../../src/services/generate.js";
import {
  regeneratePinned,
  verifyArtifactBytes,
} from "../../src/sync/regenerate.js";
import { verifySnapshot } from "../../src/sync/snapshot.js";
import { emitTypeArtifacts } from "../../src/types/index.js";
import {
  bytes,
  canonical,
  digest,
  endpoint,
  fixture,
  op,
  pass,
  resource,
} from "./snapshot-fixture.mjs";

function baseline(mode = "types", value = fixture()) {
  const snapshotBytes = bytes(value);
  const recovered = pass(verifySnapshot(resource, snapshotBytes));
  const settings = {
    configDigest: digest("synthetic generation settings, preset and versions"),
    policyDigest: digest("synthetic current policy"),
    generatedRoot: "src/generated",
    toolchain: {
      frontspan: "0.0.0",
      parser: "1.18.1",
      emitter: "0.0.0",
      formatter: "3.10.1",
    },
    profile: { mode },
  };
  const input = {
    ir: recovered.selectedIR,
    generatedRoot: settings.generatedRoot,
  };
  const base = pass(planGeneration(input));
  let plan = base;
  let artifacts;
  if (mode === "types") {
    artifacts = pass(
      finalizeArtifacts(base, pass(emitTypeArtifacts(input, base))),
    );
  } else if (mode === "schemas") {
    plan = pass(planSchemaGeneration(input)).plan;
    artifacts = pass(generateSchemas(input));
  } else {
    const authority = {
      policyDigest: settings.policyDigest,
      admissions: new Map([
        [
          endpoint,
          {
            access: "public-direct",
            inputDigest: base.inputDigest,
            operationDigest: directOperationDigest(
              input.ir,
              input.ir.endpoints[endpoint],
            ),
            policyRef: endpoint,
            policyDigest: settings.policyDigest,
            source: {
              resourceId: resource,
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
    if (mode === "services") {
      const endpointIds = [endpoint];
      settings.profile = { mode, endpointIds, authority };
      plan = pass(planDirectServices(input, endpointIds, authority)).plan;
      artifacts = pass(generateDirectServices(input, endpointIds, authority));
    } else if (mode === "validated-services") {
      const endpointIds = [endpoint];
      settings.profile = { mode, endpointIds, authority };
      const direct = pass(planDirectServices(input, endpointIds, authority));
      plan = pass(addSchemaArtifacts(input, direct.plan)).plan;
      artifacts = pass(
        generateValidatedDirectServices(input, endpointIds, authority),
      );
    } else {
      const selections = [{ endpointId: endpoint, keySafeParameters: [] }];
      settings.profile = { mode, selections, authority };
      plan = pass(renderQueryGeneration(input, selections, authority)).plan;
      artifacts = pass(generateQueryHelpers(input, selections, authority));
    }
  }
  // The lock and its generation hash are assembled independently of replay/lock projection.
  const lock = {
    lockVersion: 1,
    irVersion: 1,
    configSchemaVersion: 1,
    toolchain: settings.toolchain,
    policyDigest: settings.policyDigest,
    generationInputDigest: digest(
      canonical({
        version: 1,
        generatedRoot: settings.generatedRoot,
        configDigest: settings.configDigest,
        policyDigest: settings.policyDigest,
        toolchain: settings.toolchain,
        planInputDigest: plan.inputDigest,
      }),
    ),
    resources: { [resource]: recovered.resourcePin },
    endpoints: recovered.endpointPins,
    artifacts: Object.fromEntries(
      artifacts.map(({ path, kind, owners, content }) => [
        path,
        {
          kind,
          owners: [...owners].sort((a, b) =>
            a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1,
          ),
          digest: digest(content),
        },
      ]),
    ),
  };
  return {
    settings,
    lock,
    snapshots: new Map([[resource, snapshotBytes]]),
    artifacts,
    input,
  };
}

function fails(result, code) {
  expect(result).toMatchObject({ ok: false, diagnostics: [{ code }] });
  expect(result).not.toHaveProperty("value");
}

it.each(["types", "schemas", "services", "validated-services", "query"])(
  "reproduces exact finalized %s artifacts offline",
  (mode) => {
    const { lock, settings, snapshots, artifacts } = baseline(mode);
    const fetch = vi.fn(() => {
      throw new Error("Unexpected fetch");
    });
    vi.stubGlobal("fetch", fetch);
    try {
      const canonicalLock = bytes(lock);
      const first = pass(regeneratePinned(canonicalLock, snapshots, settings));
      const second = pass(
        regeneratePinned(
          Buffer.from(canonicalLock),
          new Map(snapshots),
          settings,
        ),
      );
      expect(first.lockDigest).toBe(digest(canonicalLock));
      expect(first.artifacts).toEqual(artifacts);
      expect(second).toEqual(first);
      expect(first.artifacts.map(({ kind }) => kind)).toEqual(
        expect.arrayContaining(
          mode === "query"
            ? ["types", "service", "schemas", "queries", "barrel"]
            : mode === "services"
              ? ["types", "service", "barrel"]
              : ["types", "barrel"],
        ),
      );
      const observed = new Map(
        artifacts.map(({ path, content }) => [path, Buffer.from(content)]),
      );
      pass(verifyArtifactBytes(first.lock, observed));
      const [path, before] = [...observed.entries()][0];
      observed.set(
        path,
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), before]),
      );
      fails(
        verifyArtifactBytes(first.lock, observed),
        "SYNC_ARTIFACT_BYTES_MISMATCH",
      );
      observed.delete(path);
      fails(verifyArtifactBytes(first.lock, observed), "SYNC_ARTIFACT_MISSING");
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it("refuses malformed or stale pins without returning partial regeneration", () => {
  const { lock, snapshots, settings } = baseline();
  const replay = (next, input = snapshots, current = settings) =>
    regeneratePinned(bytes(next), input, current);
  fails(regeneratePinned(undefined, snapshots, settings), "SYNC_LOCK_MISSING");
  fails(
    regeneratePinned(Buffer.from([0xff]), snapshots, settings),
    "SYNC_LOCK_INVALID",
  );
  fails(replay({ ...lock, lockVersion: 2 }), "SYNC_LOCK_VERSION");
  fails(replay(lock, new Map()), "SNAPSHOT_MISSING");
  fails(
    replay(lock, new Map([[resource, Buffer.from("{}\n")]])),
    "SNAPSHOT_BYTES_MISMATCH",
  );
  fails(
    replay(lock, new Map([...snapshots, ["extra", Buffer.from("{}\n")]])),
    "SYNC_SNAPSHOT_SET_MISMATCH",
  );
  for (const field of ["frontspan", "parser", "emitter", "formatter"])
    fails(
      replay({ ...lock, toolchain: { ...lock.toolchain, [field]: "2.0.0" } }),
      "SYNC_TOOLCHAIN_MISMATCH",
    );
  fails(
    replay({ ...lock, policyDigest: digest("changed") }),
    "SYNC_POLICY_MISMATCH",
  );
  fails(
    replay(lock, snapshots, {
      ...settings,
      configDigest: digest("changed config or preset"),
    }),
    "SYNC_GENERATION_INPUT_MISMATCH",
  );
  fails(
    replay({
      ...lock,
      resources: {
        [resource]: {
          ...lock.resources[resource],
          sourceDigest: digest("changed"),
        },
      },
    }),
    "SNAPSHOT_SOURCE_MISMATCH",
  );
  fails(
    replay({
      ...lock,
      endpoints: {
        [endpoint]: {
          ...lock.endpoints[endpoint],
          exposedDigest: digest("changed"),
        },
      },
    }),
    "SYNC_EXPOSED_MISMATCH",
  );
  const path = Object.keys(lock.artifacts)[0];
  fails(
    replay({
      ...lock,
      artifacts: {
        ...lock.artifacts,
        [path]: { ...lock.artifacts[path], digest: digest("changed") },
      },
    }),
    "SYNC_ARTIFACT_PIN_MISMATCH",
  );
});

it("cannot derive runtime admission from a lock or snapshot", () => {
  const { lock, settings, snapshots } = baseline("query");
  const profile = {
    ...settings.profile,
    authority: { ...settings.profile.authority, admissions: new Map() },
  };
  fails(
    regeneratePinned(bytes(lock), snapshots, { ...settings, profile }),
    "SYNC_GENERATION_INVALID",
  );
  const other = fixture();
  other.basePath = "/v2";
  const changed = baseline("query", other);
  fails(
    regeneratePinned(bytes(changed.lock), changed.snapshots, changed.settings),
    "SYNC_GENERATION_INVALID",
  );
});
