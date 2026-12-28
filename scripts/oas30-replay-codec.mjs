import process from "node:process";
import { performance } from "node:perf_hooks";
import { isProxy, isSharedArrayBuffer, isUint8Array } from "node:util/types";
import ts from "typescript";
import { outputNormalizationVersion } from "../packages/codegen/src/artifacts/index.ts";
import { canonicalJson } from "../packages/codegen/src/plan/canonical.ts";
import { observePublicSurface } from "../packages/codegen/src/sync/public-surface.ts";
import { generationInputDigest } from "../packages/codegen/src/sync/regenerate.ts";
import {
  byteDigest,
  snapshotUtf8,
  utf8Bytes,
} from "../packages/codegen/src/sync/snapshot-bytes.mjs";
import { maxSnapshotBytes } from "../packages/codegen/src/sync/snapshot.ts";
import { parseStrictJson } from "../packages/openapi/preflight/oas30/capture.mjs";
import {
  captureConfiguredSelection,
  reselect,
} from "../packages/openapi/preflight/oas30/catalog.mjs";
import { renderTypes } from "./oas30-types.mjs";
import {
  project,
  requireValid,
  same,
  validateGraph,
} from "./oas30-replay-graph.mjs";

const digest = (value) => byteDigest(utf8Bytes(canonicalJson(value)));
const validDigest = (value) =>
  typeof value === "string" && /^sha256:[a-f0-9]{64}$/u.test(value);
const invalid = () => new Error("Invalid private replay.");
const toolchain = Object.freeze({
  frontspan: "0.0.0",
  parser: "1.5.0",
  yaml: "5.5.0",
  emitter: "0.0.0",
  formatter: outputNormalizationVersion,
  typescript: ts.version,
  node: process.versions.node,
});

// JSON-only evidence. Reject accessor, proxy, sparse and non-enumerable
// substitutes before any caller field can be used, even for the initial hash.
function bounded(value, snapshot = false) {
  let nodes = 100_000,
    units = 8 * 1024 ** 2;
  function charge(text, slot) {
    units -= text.length;
    requireValid(units >= 0);
    // Do not silently rewrite credential, URL or machine-path literals in semantic slots.
    if (snapshot)
      requireValid(
        !/(:\/\/|file:|^\\\\|^\/\/|^[a-z]:[\\/])/iu.test(text) &&
          (!/^\s*\//u.test(text) ||
            [
              "path",
              "pointer",
              "fromPointer",
              "toPointer",
              "unsupported",
            ].includes(slot)) &&
          !/\b(?:basic|bearer)\s+\S/iu.test(text),
      );
  }
  function visit(item, depth, slot) {
    requireValid(--nodes >= 0 && depth <= 64 && !isProxy(item));
    if (typeof item === "string") charge(item, slot);
    if (item === null || typeof item !== "object") {
      requireValid(
        item === null ||
          ["string", "boolean"].includes(typeof item) ||
          (Number.isFinite(item) && !Object.is(item, -0)),
      );
      return;
    }
    const array = Array.isArray(item);
    const proto = Object.getPrototypeOf(item);
    requireValid(
      array
        ? proto === Array.prototype
        : proto === null || proto === Object.prototype,
    );
    const keys = Reflect.ownKeys(item);
    requireValid(
      keys.length <= nodes + 1 && (!array || keys.length === item.length + 1),
    );
    for (const [index, key] of keys.entries()) {
      if (array && key === "length") continue;
      requireValid(
        typeof key === "string" && (!array || key === String(index)),
      );
      const field = Object.getOwnPropertyDescriptor(item, key);
      requireValid(field.enumerable && Object.hasOwn(field, "value"));
      charge(key);
      visit(field.value, depth + 1, array ? slot : key);
    }
  }
  visit(value, 0);
}

function detach(bytes, snapshotDigest) {
  requireValid(isUint8Array(bytes));
  const prototype = Object.getPrototypeOf(Uint8Array.prototype);
  const length = Reflect.get(prototype, "byteLength", bytes);
  requireValid(
    length > 0 &&
      length <= maxSnapshotBytes &&
      !isSharedArrayBuffer(Reflect.get(prototype, "buffer", bytes)),
  );
  const copy = new Uint8Array(bytes);
  requireValid(byteDigest(copy) === snapshotDigest);
  return copy;
}
function decode(copy) {
  const text = snapshotUtf8(copy);
  const snapshot = parseStrictJson(text);
  bounded(snapshot, true);
  requireValid(canonicalJson(snapshot) + "\n" === text);
  return snapshot;
}

function sourceDigest(snapshot) {
  const {
    format,
    irVersion,
    resourceId,
    rootDocumentId,
    dialect,
    schemas,
    refs,
    notEdges,
    findings,
    operationFindings,
    blockedOperations,
  } = snapshot;
  const source = { ...snapshot.source };
  delete source.documentDigest;
  return digest({
    format,
    irVersion,
    resourceId,
    rootDocumentId,
    dialect,
    source,
    schemas,
    refs,
    notEdges,
    findings,
    operationFindings,
    blockedOperations,
  });
}
function configuredPins(offlineReplayPins, config, effective, options) {
  const presets = (config.root.value.presets ?? []).map(
    ({ package: name, version }) => {
      const active = options.evidence.find(
        (row) => row.package === name && row.version === version,
      );
      return { package: name, version, digest: active.expectedDigest };
    },
  );
  return {
    ...offlineReplayPins(config, effective, options),
    presetDigest: digest(presets),
  };
}
function context(snapshot, { configDigest, policyDigest, presetDigest }) {
  requireValid([configDigest, policyDigest, presetDigest].every(validDigest));
  const {
    format,
    irVersion,
    resourceId,
    rootDocumentId,
    dialect,
    generatedRoot,
    intents,
  } = snapshot;
  return {
    format,
    irVersion,
    resourceId,
    rootDocumentId,
    dialect,
    generatedRoot,
    intentsDigest: digest(intents),
    profile: { mode: "types" },
    configDigest,
    policyDigest,
    presetDigest,
    toolchain,
  };
}
function render(ir, generatedRoot) {
  const result = renderTypes(ir, generatedRoot);
  requireValid(result.ok);
  return result.value;
}
export function renderReplay(ir, generatedRoot) {
  try {
    return render(ir, generatedRoot).artifacts;
  } catch {
    throw invalid();
  }
}

function select(snapshot, intents) {
  // The selector validates a diagnostic message but never interprets it.
  const operationFindings = snapshot.operationFindings.map(
    ({ operationId, diagnostic }) => ({
      operationId,
      diagnostic: { ...diagnostic, message: "Unsupported operation." },
    }),
  );
  const result = reselect({ ...snapshot, intents, operationFindings });
  requireValid(result.ok);
  return result.value;
}
function evidence(
  role,
  snapshot,
  snapshotDigest,
  config,
  selectedIR,
  { plan, artifacts },
) {
  const scope = context(snapshot, config);
  const endpointPins = {};
  const union = new Set();
  for (const intent of snapshot.intents) {
    const { endpoints, schemas } = select(snapshot, [intent]);
    const endpoint = endpoints[intent.id];
    requireValid(same(endpoint, selectedIR.endpoints[intent.id]));
    for (const [id, node] of Object.entries(schemas)) {
      requireValid(same(node, selectedIR.schemas[id]));
      union.add(id);
    }
    endpointPins[intent.id] = {
      sourceOperationId: endpoint.source.operationId,
      exposedDigest: digest({ irVersion: 1, endpoint, schemas }),
    };
  }
  requireValid(union.size === Object.keys(selectedIR.schemas).length);
  const signatures = [...observePublicSurface(artifacts).values()];
  requireValid(signatures.length > 0);
  const pins = {
    role,
    ...scope,
    contextDigest: digest(scope),
    rawDigest: snapshot.rawDigest,
    snapshotDigest,
    sourceDigest: sourceDigest(snapshot),
    selectedDigest: digest(selectedIR),
    endpointPins,
    planInputDigest: plan.inputDigest,
    planDigest: digest(plan),
    generationDigest: generationInputDigest(scope, plan),
    manifest: artifacts.map(({ path, kind, owners, dependencies, digest }) => ({
      path,
      kind,
      owners,
      dependencies,
      digest,
    })),
    signatures,
  };
  return { ...pins, bindingDigest: digest(pins) };
}

// Provision only from the original configured selection. The embedding must
// independently authorize this complete role pin set, never the replay bytes.
export async function provision(role, request) {
  try {
    requireValid(role === "baseline" || role === "candidate");
    const { offlineReplayPins } =
      await import("../packages/codegen/src/sync/workflow.ts");
    let config;
    const selection = await captureConfiguredSelection(request, (...inputs) => {
      config = configuredPins(offlineReplayPins, ...inputs);
    });
    requireValid(selection.ok && config);
    const snapshot = project(selection);
    bounded(snapshot, true);
    const bytes = utf8Bytes(canonicalJson(snapshot) + "\n");
    requireValid(bytes.length <= maxSnapshotBytes);
    validateGraph(snapshot);
    const { selectedIR, generatedRoot } = selection.value;
    const original = render(selectedIR, generatedRoot);
    const pins = evidence(
      role,
      snapshot,
      byteDigest(bytes),
      config,
      selectedIR,
      original,
    );
    // Compare against the original, not a newly blessed sanitized render.
    const replay = verify(role, bytes, pins);
    requireValid(same(original.artifacts, replay.artifacts));
    return { bytes, pins };
  } catch {
    throw invalid();
  }
}

export function checkPins(role, bytes, pins) {
  bounded(pins);
  requireValid(
    (role === "baseline" || role === "candidate") &&
      pins.role === role &&
      validDigest(pins.snapshotDigest) &&
      validDigest(pins.rawDigest),
  );
  const { bindingDigest, ...committed } = pins;
  requireValid(digest(committed) === bindingDigest);
  return detach(bytes, pins.snapshotDigest);
}

export function verify(role, bytes, pins) {
  try {
    const start = performance.now();
    const snapshot = decode(checkPins(role, bytes, pins));
    // Attest the entire catalog before traversing any caller-supplied edges.
    requireValid(
      snapshot.rawDigest === pins.rawDigest &&
        sourceDigest(snapshot) === pins.sourceDigest &&
        digest(context(snapshot, pins)) === pins.contextDigest,
    );
    validateGraph(snapshot);
    const selectedIR = select(snapshot, snapshot.intents);
    requireValid(
      same(snapshot.endpoints, selectedIR.endpoints) &&
        same(
          snapshot.selectedOperations,
          Object.keys(selectedIR.sources.inventory.operations).sort(),
        ) &&
        digest(selectedIR) === pins.selectedDigest,
    );
    const rendered = render(selectedIR, snapshot.generatedRoot);
    const actual = evidence(
      role,
      snapshot,
      pins.snapshotDigest,
      pins,
      selectedIR,
      rendered,
    );
    requireValid(same(actual, pins) && performance.now() - start <= 5000);
    const {
      rawDigest,
      sourceDigest: semantic,
      snapshotDigest,
      contextDigest,
      generationDigest,
    } = actual;
    return {
      snapshot,
      selectedIR,
      artifacts: rendered.artifacts,
      bindingDigest: actual.bindingDigest,
      resourcePin: { rawDigest, sourceDigest: semantic, snapshotDigest },
      contextDigest,
      generationDigest,
    };
  } catch {
    throw invalid();
  }
}
