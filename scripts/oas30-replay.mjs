import process from "node:process";
import { isProxy } from "node:util/types";
import { comparePrivateReplay } from "../packages/codegen/src/sync/diff.ts";
import { observePublicSurface } from "../packages/codegen/src/sync/public-surface.ts";
import { checkPins, verify, renderReplay } from "./oas30-replay-codec.mjs";
import { requireValid, same } from "./oas30-replay-graph.mjs";
import node24 from "./oas30-pins-24.22.3.json" with { type: "json" };
import node26 from "./oas30-pins-26.13.1.json" with { type: "json" };

// Separately recorded from configured originals, not from the bytes being replayed.
// These private fixture commitments cover the complete role pin set, not a verdict.
const fixtures = new Map(
  Object.entries(
    { "24.22.3": node24, "26.13.1": node26 }[process.versions.node] ?? {},
  ),
);
function prepare(input, role, key) {
  requireValid(
    !isProxy(input) &&
      Object.getPrototypeOf(input) === Object.prototype &&
      Reflect.ownKeys(input).length === 2,
  );
  const { bytes, pins } = Object.getOwnPropertyDescriptors(input);
  requireValid(
    bytes?.enumerable &&
      pins?.enumerable &&
      Object.hasOwn(bytes, "value") &&
      Object.hasOwn(pins, "value"),
  );
  const copy = checkPins(role, bytes.value, pins.value);
  requireValid(fixtures.get(key) === pins.value.bindingDigest);
  return { bytes: copy, pins: pins.value };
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

function localeProof(old, next) {
  const endpointId = "catalog.detail";
  const endpoint = next.selectedIR.endpoints[endpointId];
  const { operationId } = endpoint.source;
  const parameterIndex = endpoint.parameters.findIndex(
    (p) => p.in === "query" && p.name === "locale" && !p.required,
  );
  if (parameterIndex < 0) return;
  const { schema } = endpoint.parameters[parameterIndex];
  // Undo just this addition. Any other change, including an unused schema,
  // negative edge or finding, must still reach the conservative comparator.
  const restored = globalThis.structuredClone(next.snapshot);
  delete restored.schemas[schema];
  restored.source.operations[operationId].parameters.splice(parameterIndex, 1);
  restored.endpoints[endpointId].parameters.splice(parameterIndex, 1);
  restored.rawDigest = old.snapshot.rawDigest;
  restored.source.documentDigest = old.snapshot.source.documentDigest;
  if (!same(restored, old.snapshot)) return;
  const ir = globalThis.structuredClone(next.selectedIR);
  ir.sources.inventory = restored.source;
  ir.sources.inventory.operations = Object.fromEntries(
    restored.selectedOperations.map((id) => [
      id,
      restored.source.operations[id],
    ]),
  );
  ir.endpoints = restored.endpoints;
  delete ir.schemas[schema];
  requireValid(
    same(ir, old.selectedIR) &&
      same(renderReplay(ir, restored.generatedRoot), old.artifacts),
  );
  const before = observePublicSurface(old.artifacts),
    after = observePublicSurface(next.artifacts);
  const exportIds = [...before.keys()]
    .filter(
      (id) => before.get(id).signatureDigest !== after.get(id)?.signatureDigest,
    )
    .sort();
  const changed = next.artifacts.filter(
    (f, i) => f.content !== old.artifacts[i]?.content,
  );
  requireValid(changed.length === 1);
  return {
    baseline: roleEvidence(old),
    candidate: roleEvidence(next),
    operationId,
    endpointId,
    parameterIndex,
    artifactPath: changed[0].path,
    exportIds,
  };
}

export function comparePair(baseline, candidate, version, format, kind) {
  try {
    requireValid(
      [version, format, kind].every(
        (x) => typeof x === "string" && /^[a-z0-9.]{1,16}$/u.test(x),
      ),
    );
    const prefix = version + "/" + format + "/";
    const a = prepare(baseline, "baseline", prefix + "baseline/base");
    const b = prepare(candidate, "candidate", prefix + "candidate/" + kind);
    requireValid(
      a.bytes.length + b.bytes.length <= 8 * 1024 ** 2 &&
        a.pins.contextDigest === b.pins.contextDigest,
    );
    const old = verify("baseline", a.bytes, a.pins),
      next = verify("candidate", b.bytes, b.pins);
    return comparePrivateReplay(old, next, localeProof(old, next));
  } catch {
    return { classification: "invalid", usablePlan: false };
  }
}
