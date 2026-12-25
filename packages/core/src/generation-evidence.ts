// Shared private validation; each generation plan keeps separate admission rules.
import {
  isProjectPath,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  encodeUtf8,
  sha256Digest,
} from "./config-io.mjs";
import type { Json } from "./ir-types.js";
import { parseStrictJson } from "./strict-json.js";

export const sha = /^sha256:[a-f0-9]{64}$/u;
const slug = /^[a-z][a-z0-9-]{0,62}$/u;
const semver = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const method = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/u;
const endpointId = /^[a-z][a-z0-9-]{0,62}\.[a-z][a-z0-9-]{0,62}$/u;
export const hash = (text: string) => sha256Digest(encodeUtf8(text));
export const fold = (value: string) =>
  value.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
export type Row = Record<string, Json>;
type LockSelection = {
  resources: readonly { value: { id: string; contract: { kind: string } } }[];
  endpoints: readonly {
    value: {
      id: string;
      resourceId: string;
      source: { method: string; path: string };
    };
  }[];
};
export type SyncRefusal = Readonly<{ ok: false; code: string }>;

export function requireEvidence(test: unknown): asserts test {
  if (!test) throw new Error("Invalid sync evidence");
}
export function map(value: unknown): Row {
  requireEvidence(
    value !== null && typeof value === "object" && !Array.isArray(value),
  );
  return value as Row;
}
export function row(value: unknown, ...keys: string[]) {
  const data = map(value);
  requireEvidence(
    Object.keys(data).length === keys.length &&
      keys.every((key) => Object.hasOwn(data, key)),
  );
  return data;
}
export function text(value: unknown, pattern?: RegExp): string {
  requireEvidence(
    typeof value === "string" &&
      value.isWellFormed() &&
      (!pattern || pattern.test(value)),
  );
  return value;
}
export function ordered(values: string[]) {
  requireEvidence(values.every((value, i) => i === 0 || values[i - 1] < value));
}
export function list(value: unknown): Json[] {
  requireEvidence(Array.isArray(value) && value.length <= 4096);
  return value as Json[];
}
export function canonical(value: Json): string {
  if (typeof value === "string") return JSON.stringify(text(value));
  if (typeof value === "number")
    requireEvidence(
      Number.isFinite(value) &&
        (!Number.isInteger(value) || Number.isSafeInteger(value)),
    );
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${canonical(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
export function exact(input: string, lf: boolean, max: number): Row {
  requireEvidence(
    typeof input === "string" &&
      input.length <= max &&
      input.isWellFormed() &&
      encodeUtf8(input).length <= max,
  );
  const value = map(parseStrictJson(input));
  requireEvidence(input === canonical(value) + (lf ? "\n" : ""));
  return value;
}
function toolchain(value: Json) {
  for (const item of Object.values(
    row(value, "frontspan", "parser", "emitter", "formatter"),
  ))
    requireEvidence(text(item, semver).length <= 64);
}
export function projectPath(value: unknown): string {
  const path = text(value);
  requireEvidence(
    isProjectPath(path) &&
      !fold(path)
        .split("/")
        .some((part) => part.startsWith(".") || part === "node_modules"),
  );
  return path;
}
export function parseLock(
  textBytes: string,
  { config }: { config: LockSelection },
  currentSelection: boolean,
) {
  const data = row(
    exact(textBytes, true, MAX_FILE_BYTES),
    "lockVersion",
    "irVersion",
    "configSchemaVersion",
    "generationInputDigest",
    "policyDigest",
    "toolchain",
    "resources",
    "endpoints",
    "artifacts",
  );
  requireEvidence(
    data.lockVersion === 1 &&
      data.irVersion === 1 &&
      data.configSchemaVersion === 1,
  );
  text(data.generationInputDigest, sha);
  text(data.policyDigest, sha);
  toolchain(data.toolchain);
  const resources = map(data.resources),
    endpoints = map(data.endpoints),
    artifacts = map(data.artifacts);
  const configured = new Set(
    config.resources
      .filter(({ value }) => value.contract.kind === "file")
      .map(({ value }) => value.id),
  );
  for (const [id, value] of Object.entries(resources)) {
    requireEvidence(slug.test(id) && configured.has(id));
    const pin = row(
      value,
      "sourceVersion",
      "rawDigest",
      "sourceDigest",
      "snapshotDigest",
    );
    requireEvidence(pin.sourceVersion === "2.0");
    for (const key of ["rawDigest", "sourceDigest", "snapshotDigest"])
      text(pin[key], sha);
  }
  for (const [id, value] of Object.entries(endpoints)) {
    requireEvidence(endpointId.test(id));
    const pin = row(value, "sourceOperationId", "exposedDigest");
    const operation = text(pin.sourceOperationId);
    const parts = list(parseStrictJson(operation));
    requireEvidence(
      parts.length === 3 &&
        Object.hasOwn(resources, text(parts[0], slug)) &&
        method.test(text(parts[1])) &&
        /^\/(?!\/)[^?#\\\p{Cc}]*$/u.test(text(parts[2])) &&
        JSON.stringify(parts) === operation,
    );
    text(pin.exposedDigest, sha);
  }
  if (currentSelection) {
    requireEvidence(Object.keys(endpoints).length === config.endpoints.length);
    for (const { value } of config.endpoints) {
      const pin = map(endpoints[value.id]);
      requireEvidence(
        pin.sourceOperationId ===
          JSON.stringify([
            value.resourceId,
            value.source.method,
            value.source.path,
          ]),
      );
    }
  }
  for (const value of Object.values(artifacts)) {
    const pin = row(value, "kind", "owners", "digest");
    requireEvidence(
      [
        "types",
        "barrel",
        "schemas",
        "service",
        "queries",
        "mutations",
        "query-scope",
      ].includes(text(pin.kind)),
    );
    text(pin.digest, sha);
    const owners = list(pin.owners);
    requireEvidence(owners.length > 0);
    let prior: [string, string] | undefined;
    for (const entry of owners) {
      const owner = list(entry);
      requireEvidence(owner.length === 2);
      const kind = text(owner[0]),
        id = text(owner[1], /^[^\p{Cc}]+$/u);
      requireEvidence(
        kind === "schema" ||
          (kind === "domain" && slug.test(id)) ||
          (kind === "endpoint" && Object.hasOwn(endpoints, id)),
      );
      requireEvidence(
        !prior || prior[0] < kind || (prior[0] === kind && prior[1] < id),
      );
      prior = [kind, id];
    }
  }
  return { data, artifacts, resources };
}

export function snapshotEvidence(value: unknown) {
  const { planText, nextLockText, nextArtifacts } = row(
    value,
    "planText",
    "nextLockText",
    "nextArtifacts",
  );
  requireEvidence(
    typeof planText === "string" &&
      planText.length <= 2 * MAX_FILE_BYTES &&
      typeof nextLockText === "string" &&
      nextLockText.length <= MAX_FILE_BYTES,
  );
  return {
    planText: text(planText),
    nextLockText: text(nextLockText),
    nextArtifacts: snapshotArtifacts(nextArtifacts),
  };
}

export function snapshotArtifacts(value: unknown) {
  const output = new Map<string, string>();
  let total = 0;
  const data = map(value);
  for (const key of Object.keys(data)) {
    const d = Object.getOwnPropertyDescriptor(data, key);
    requireEvidence(d && Object.hasOwn(d, "value") && output.size < 1024);
    const contents = text(d.value);
    requireEvidence(contents.length <= MAX_FILE_BYTES);
    const size = encodeUtf8(contents).length;
    total += size;
    requireEvidence(size <= MAX_FILE_BYTES && total <= MAX_TOTAL_BYTES);
    output.set(projectPath(key), contents);
  }
  return output;
}

export function refusal(error: unknown): SyncRefusal {
  const code =
    error !== null && typeof error === "object" && "code" in error
      ? error.code
      : undefined;
  return {
    ok: false as const,
    code:
      typeof code === "string" &&
      [
        "TX_BUSY",
        "TX_CONFLICT",
        "TX_MANUAL",
        "TX_REVALIDATE",
        "TX_IO",
      ].includes(code)
        ? code
        : "TX_INVALID",
  };
}
