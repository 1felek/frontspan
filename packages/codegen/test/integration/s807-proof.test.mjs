import process from "node:process";
import { beforeAll, describe, expect, test } from "vitest";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { configured } from "../../../../scripts/oas30-fixture.mjs";
import { byteDigest } from "../../src/sync/snapshot-bytes.mjs";
import { provision, verify } from "../../../../scripts/oas30-replay-codec.mjs";
import { comparePrivateReplay, compareSync } from "../../src/sync/diff.js";
import { observePublicSurface } from "../../src/sync/public-surface.js";
import { verifySnapshot } from "../../src/sync/snapshot.js";
import { bytes, changeText, fixture, resource } from "../sync/diff-fixture.mjs";
import { side, document, endpoints } from "./s807-fixture.mjs";

const invalid = { classification: "invalid", usablePlan: false };
async function verified(role, kind) {
  const evidence = await side(role, kind);
  return verify(role, evidence.bytes, evidence.pins);
}

function changedExports(old, next) {
  const before = observePublicSurface(old.artifacts);
  const after = observePublicSurface(next.artifacts);
  expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
  return [...before.keys()]
    .filter(
      (id) => before.get(id).signatureDigest !== after.get(id).signatureDigest,
    )
    .sort();
}

function roleEvidence({
  bindingDigest,
  contextDigest,
  generationDigest,
  resourcePin,
}) {
  return {
    bindingDigest,
    contextDigest,
    generationDigest,
    snapshotDigest: resourcePin.snapshotDigest,
  };
}

function bindings(old, next) {
  const endpoint = next.selectedIR.endpoints["catalog.detail"];
  const { operationId } = endpoint.source;
  const { parameters } = next.snapshot.source.operations[operationId];
  const parameterIndex = parameters.findIndex(
    (p) => p.in === "query" && p.name === "locale",
  );
  const module = next.artifacts.find(
    (file) =>
      file.kind === "types" &&
      file.owners.some(
        ([kind, id]) => kind === "endpoint" && id === endpoint.id,
      ),
  );
  return {
    baseline: roleEvidence(old),
    candidate: roleEvidence(next),
    operationId,
    endpointId: endpoint.id,
    parameterIndex,
    artifactPath: module.path,
    exportIds: changedExports(old, next),
  };
}

let old, next, proof;
describe.runIf(process.platform === "darwin")("private replay proof", () => {
  beforeAll(async () => {
    old = await verified("baseline", "base");
    next = await verified("candidate", "optional");
    proof = bindings(old, next);
  });

  test("only a complete optional-input proof explains both barrel surfaces and the module", () => {
    expect(proof.exportIds).toHaveLength(4);
    for (const supplied of [undefined, proof]) {
      const result = comparePrivateReplay(old, next, supplied);
      const severity = supplied ? "compatible" : "review-required";
      expect(result.classification).toBe(severity);
      expect(
        result.changes.filter(
          (c) => c.kind === "export-signature" && c.severity === severity,
        ),
      ).toHaveLength(4);
      expect(result.changes).toContainEqual(
        expect.objectContaining({
          boundary: "artifact",
          kind: supplied ? "optional-input" : "unexplained-bytes",
          severity,
        }),
      );
      for (const impact of [result.oldImpact, result.newImpact]) {
        expect(impact.endpoints).toEqual([proof.endpointId]);
        expect(impact.artifacts).toEqual([
          "src/generated/catalog/index.ts",
          proof.artifactPath,
          "src/generated/index.ts",
        ]);
      }
    }
  });

  test("proof cannot be reused for different verified raw bytes or reversed roles", async () => {
    const raw = await verified("baseline", "raw");
    expect(
      comparePrivateReplay(raw, next, bindings(raw, next)).classification,
    ).toBe("compatible");
    expect(comparePrivateReplay(raw, next, proof)).toStrictEqual(invalid);
    expect(comparePrivateReplay(next, old, proof)).toStrictEqual(invalid);
    expect(
      comparePrivateReplay(old, next, {
        ...proof,
        baseline: proof.candidate,
        candidate: proof.baseline,
      }),
    ).toStrictEqual(invalid);
  });

  test("identical snapshots with different verified preset inputs cannot reuse the original proof", async () => {
    async function changed(role, kind) {
      return configured(
        JSON.stringify(document(kind)),
        "json",
        endpoints,
        async (request) => {
          const path = join(
            request.projectRoot,
            "installed/frontspan-preset.json",
          );
          appendFileSync(path, " ");
          request.evidence[0].expectedDigest = byteDigest(readFileSync(path));
          const { bytes, pins } = await provision(role, request);
          return verify(role, bytes, pins);
        },
        undefined,
        "inventory",
      );
    }
    const a = await changed("baseline", "base"),
      b = await changed("candidate", "optional");
    for (const [original, updated] of [
      [old, a],
      [next, b],
    ]) {
      expect(updated.resourcePin).toEqual(original.resourcePin);
      for (const key of ["bindingDigest", "contextDigest", "generationDigest"])
        expect(updated[key]).not.toBe(original[key]);
    }
    const rebound = bindings(a, b);
    expect(comparePrivateReplay(a, b, rebound).classification).toBe(
      "compatible",
    );
    expect(comparePrivateReplay(a, b, proof)).toStrictEqual(invalid);
    for (const role of ["baseline", "candidate"])
      for (const field of [
        "bindingDigest",
        "contextDigest",
        "generationDigest",
      ])
        expect(
          comparePrivateReplay(a, b, {
            ...rebound,
            [role]: { ...rebound[role], [field]: proof[role][field] },
          }),
        ).toStrictEqual(invalid);
  });

  test("missing, inconsistent and surplus proof fields refuse atomically", () => {
    for (const key of Object.keys(proof)) {
      const partial = { ...proof };
      delete partial[key];
      expect(comparePrivateReplay(old, next, partial), key).toStrictEqual(
        invalid,
      );
    }
    const orders = next.selectedIR.endpoints["orders.detail"];
    for (const patch of [
      { operationId: orders.source.operationId },
      { endpointId: orders.id },
      { parameterIndex: 0 },
      { artifactPath: "src/generated/orders/types.ts" },
      { exportIds: proof.exportIds.slice(1) },
      { exportIds: [...proof.exportIds, proof.exportIds[0]] },
      { classification: "compatible" },
    ])
      expect(
        comparePrivateReplay(old, next, { ...proof, ...patch }),
        JSON.stringify(patch),
      ).toStrictEqual(invalid);
  });

  test("changed serialization or lost parameter provenance invalidates the proof", () => {
    for (const patch of [{ explode: false }, { origin: undefined }]) {
      const altered = globalThis.structuredClone(next);
      const { operationId, endpointId, parameterIndex } = proof;
      for (const contract of [
        altered.snapshot.source.operations[operationId],
        altered.selectedIR.sources.inventory.operations[operationId],
        altered.selectedIR.endpoints[endpointId],
      ]) {
        Object.assign(contract.parameters[parameterIndex], patch);
      }
      expect(comparePrivateReplay(old, altered, proof)).toStrictEqual(invalid);
    }
  });

  test.each([
    ["catalog/types", (text) => text.replace("query?:", "query:"), 4],
    ["index", (text) => text + "\n", 4],
    [
      "orders/types",
      (text) => text.replace("itemId: string", "itemId: number"),
      8,
    ],
  ])(
    "unexplained bytes in %s cannot ride on an optional-input proof",
    (key, edit, count) => {
      const altered = globalThis.structuredClone(next);
      changeText(altered, key, edit);
      expect(altered.artifacts).not.toEqual(next.artifacts);
      expect(changedExports(old, altered)).toHaveLength(count);
      const result = comparePrivateReplay(old, altered);
      expect(result.classification).toBe("review-required");
      expect(result.changes).toContainEqual(
        expect.objectContaining({
          kind: "unexplained-bytes",
          severity: "review-required",
        }),
      );
      expect(
        result.changes.filter(
          (c) =>
            c.kind === "export-signature" && c.severity === "review-required",
        ),
      ).toHaveLength(count);
      expect(comparePrivateReplay(old, altered, proof)).toStrictEqual(invalid);
    },
  );

  test("a required query cannot use a proof derived from its own verified pair", async () => {
    const required = await verified("candidate", "required");
    const result = comparePrivateReplay(old, required);
    expect(result.classification).toBe("breaking");
    for (const boundary of ["source", "exposed"]) {
      expect(result.changes).toContainEqual(
        expect.objectContaining({
          boundary,
          kind: "request",
          severity: "breaking",
        }),
      );
    }
    expect(
      comparePrivateReplay(old, required, bindings(old, required)),
    ).toStrictEqual(invalid);
  });

  test("optional input never masks shared response breakage, even with rebound pins", async () => {
    const combined = await verified("candidate", "combined");
    const result = comparePrivateReplay(old, combined);
    expect(result.classification).toBe("breaking");
    for (const boundary of ["source", "exposed"]) {
      expect(
        result.changes.filter(
          (c) =>
            c.boundary === boundary &&
            c.kind === "response" &&
            c.severity === "breaking",
        ),
      ).toHaveLength(2);
    }
    for (const impact of [result.oldImpact, result.newImpact])
      expect(impact.endpoints).toEqual(["catalog.detail", "orders.detail"]);
    expect(
      comparePrivateReplay(old, combined, {
        ...proof,
        candidate: roleEvidence(combined),
      }),
    ).toStrictEqual(invalid);
  });

  test("verified Swagger and private sides stay isolated at both entry points", () => {
    const { snapshot, ...rest } = fixture();
    const swagger = verifySnapshot(resource, bytes(snapshot));
    expect(swagger.ok).toBe(true);
    const ready = {
      ok: true,
      value: { ...rest, snapshots: { [resource]: swagger.value } },
    };
    expect(compareSync(ready, ready).classification).toBe("metadata-only");
    const wrap = (side) => ({
      ok: true,
      value: {
        snapshots: { inventory: side },
        artifacts: side.artifacts,
        contextDigest: side.contextDigest,
      },
    });
    expect(compareSync(wrap(old), wrap(old))).toStrictEqual(invalid);
    expect(compareSync(wrap(old), wrap(next))).toStrictEqual(invalid);
    expect(compareSync(ready, wrap(next))).toStrictEqual(invalid);
    expect(compareSync(wrap(old), ready)).toStrictEqual(invalid);
    expect(
      comparePrivateReplay({ ...old, ...swagger.value }, next),
    ).toStrictEqual(invalid);
  });
});
