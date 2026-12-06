import { Buffer } from "node:buffer";

const maxResponseBytes = 256 * 1024;
const overflow = Symbol("response limit");
const diagnosticCodes = [
  "CONFIG_INVALID",
  "EVIDENCE_UNAVAILABLE",
  "BASELINE_INVALID",
  "TRANSITION_INVALID",
  "OWNERSHIP_CONFLICT",
  "STALE",
  "RESULT_TOO_LARGE",
];
const classifications = [
  "metadata-only",
  "compatible",
  "review-required",
  "breaking",
];
const slug = /^[a-z][a-z0-9-]{0,62}(?![\s\S])/;
const endpoint = /^[a-z][a-z0-9-]{0,62}\.[a-z][a-z0-9-]{0,62}(?![\s\S])/;
const member = (list) => (value) => list.includes(value);
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const text = (pattern) => (value) =>
  typeof value === "string" && value.length <= 127 && pattern.test(value);
const diagnostics = [
  { code: member(diagnosticCodes), severity: member(["error"]) },
];
const data = {
  project: {
    configVersion: member([1]),
    profile: (value) => value === null || text(slug)(value),
    resources: [{ id: text(slug) }],
    endpoints: [
      {
        id: text(endpoint),
        resourceId: text(slug),
        mode: member(["direct", "proxy"]),
      },
    ],
    diagnostics,
  },
  check: { status: member(["clean"]) },
  preview: {
    classification: member(classifications),
    planDigest: text(/^sha256:[0-9a-f]{64}(?![\s\S])/),
    impact: { endpointIds: [text(endpoint)], artifactCount: count },
    changes: Object.fromEntries(
      classifications.map((classification) => [classification, count]),
    ),
  },
};
const syncFaults = [
  "evidence-unavailable",
  "invalid-baseline",
  "ownership-conflict",
  "stale",
];
const faults = {
  project: ["invalid-config", "evidence-unavailable", "result-too-large"],
  check: syncFaults,
  preview: [...syncFaults, "invalid-transition", "result-too-large"],
};
const faultStatus = {
  "evidence-unavailable": 403,
  "ownership-conflict": 409,
  stale: 409,
  "invalid-config": 422,
  "invalid-baseline": 422,
  "invalid-transition": 422,
  "result-too-large": 422,
};

function invalid() {
  throw new Error("Invalid Studio service result");
}

function field(object, key) {
  if (object === null || typeof object !== "object") invalid();
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor || !Object.hasOwn(descriptor, "value")) invalid();
  return descriptor.value;
}

export function encodeReadResult(role, reply) {
  const pieces = [];
  let size = 0;
  // Encode only declared fields and stop at the byte cap before making a joined response string.
  function append(piece) {
    size += Buffer.byteLength(piece);
    if (size > maxResponseBytes) throw overflow;
    pieces.push(piece);
  }
  function encode(schema, value) {
    if (typeof schema === "function") {
      if (!schema(value)) invalid();
      append(JSON.stringify(value));
    } else if (Array.isArray(schema)) {
      if (!Array.isArray(value)) invalid();
      append("[");
      for (let i = 0; i < value.length; i++) {
        if (i) append(",");
        encode(schema[0], field(value, i));
      }
      append("]");
    } else {
      if (value === null || typeof value !== "object" || Array.isArray(value))
        invalid();
      append("{");
      let first = true;
      for (const [key, child] of Object.entries(schema)) {
        if (!first) append(",");
        first = false;
        append(`${JSON.stringify(key)}:`);
        encode(child, field(value, key));
      }
      append("}");
    }
  }
  const ok = field(reply, "ok");
  if (ok !== true && ok !== false) invalid();
  const reason = ok ? undefined : field(reply, "reason");
  if (!ok && !faults[role].includes(reason)) invalid();
  const schema = ok
    ? { ok: member([true]), data: data[role] }
    : { ok: member([false]), reason: member(faults[role]), diagnostics };
  try {
    append('{"schemaVersion":1,"result":');
    encode(schema, reply);
    append("}");
    return { status: ok ? 200 : faultStatus[reason], body: pieces.join("") };
  } catch (error) {
    if (error !== overflow) throw error;
    return undefined;
  }
}
