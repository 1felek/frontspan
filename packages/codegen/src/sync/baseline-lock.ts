import type {
  Artifact,
  Outcome,
  Owner,
  PlannedArtifact,
} from "../internal/contracts.js";
import { sha256, utf8Length } from "../internal/digest.mjs";
import {
  Problems,
  compare,
  portablePath,
  safeGeneratedPath,
  validateArtifactGraph,
} from "../internal/validation.js";
import { canonicalJson } from "../plan/canonical.js";

export const baselineLockPath = "frontspan/frontspan.lock.json";
const snapshotRoot = "frontspan/contracts/.snapshots";
// Stay within Core's existing per-file revision reader limit.
const maxLockBytes = 256 * 1024;
const sha = /^sha256:[a-f0-9]{64}$/u;
const slug = /^[a-z][a-z0-9-]{0,62}$/u;
// Core's strict JSON reader rejects these object keys before revision capture.
const resourceSlug = (id: string) =>
  slug.test(id) &&
  portablePath(id) &&
  id !== "constructor" &&
  id !== "prototype";
const endpointId = /^[a-z][a-z0-9-]{0,62}\.[a-z][a-z0-9-]{0,62}$/u;
const pinnedVersion =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const methods = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);
const kinds = new Set([
  "types",
  "barrel",
  "schemas",
  "service",
  "queries",
  "mutations",
  "query-scope",
] satisfies PlannedArtifact["kind"][]);

type ResourcePin = Readonly<{
  sourceVersion: "2.0";
  rawDigest: string;
  sourceDigest: string;
  snapshotDigest: string;
}>;
type EndpointPin = Readonly<{
  sourceOperationId: string;
  exposedDigest: string;
}>;
export type ArtifactPin = Readonly<{
  kind: PlannedArtifact["kind"];
  owners: readonly Owner[];
  digest: string;
}>;
export type BaselineLock = Readonly<{
  lockVersion: 1;
  irVersion: 1;
  configSchemaVersion: 1;
  toolchain: Readonly<
    Record<"frontspan" | "parser" | "emitter" | "formatter", string>
  >;
  generationInputDigest: string;
  policyDigest: string;
  resources: Readonly<Record<string, ResourcePin>>;
  endpoints: Readonly<Record<string, EndpointPin>>;
  artifacts: Readonly<Record<string, ArtifactPin>>;
}>;

function object(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function fields(
  value: unknown,
  ...keys: string[]
): value is Record<string, unknown> {
  return (
    object(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

const matches = (value: unknown, pattern: RegExp): value is string =>
  typeof value === "string" && pattern.test(value);

function hasSafeText(value: string): boolean {
  if (!value.isWellFormed()) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return false;
  }
  return true;
}

function operationRef(
  value: unknown,
  resources: Record<string, unknown>,
): boolean {
  if (typeof value !== "string") return false;
  try {
    const parts: unknown = JSON.parse(value);
    if (!Array.isArray(parts) || parts.length !== 3) return false;
    const [resource, method, path]: unknown[] = parts;
    return (
      typeof resource === "string" &&
      Object.hasOwn(resources, resource) &&
      typeof method === "string" &&
      methods.has(method) &&
      typeof path === "string" &&
      hasSafeText(path) &&
      /^\/(?!\/)[^?#\\]*$/u.test(path) &&
      JSON.stringify(parts) === value
    );
  } catch {
    return false;
  }
}

const compareOwner = (a: Owner, b: Owner) =>
  compare(a[0], b[0]) || compare(a[1], b[1]);

/** Copy only finalized metadata; the lock canonicalizes ownership independently of emit order. */
export function artifactPin(artifact: Artifact): ArtifactPin {
  return {
    kind: artifact.kind,
    owners: artifact.owners
      .map<Owner>(([kind, id]) => [kind, id])
      .sort(compareOwner),
    digest: artifact.digest,
  };
}

function owners(
  value: unknown,
  endpoints: Record<string, unknown>,
): value is Owner[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  let previous: Owner | undefined;
  for (const owner of value as unknown[]) {
    if (!Array.isArray(owner) || owner.length !== 2) return false;
    const [kind, id]: unknown[] = owner;
    if (typeof id !== "string" || !hasSafeText(id)) return false;
    if (kind === "endpoint") {
      if (!Object.hasOwn(endpoints, id)) return false;
    } else if (kind === "domain") {
      if (!slug.test(id)) return false;
    } else if (kind !== "schema" || id.length === 0) return false;
    const current: Owner = [kind, id];
    if (previous && compareOwner(previous, current) >= 0) return false;
    previous = current;
  }
  return true;
}

function valid(value: unknown): value is BaselineLock {
  if (
    !fields(
      value,
      "lockVersion",
      "irVersion",
      "configSchemaVersion",
      "toolchain",
      "generationInputDigest",
      "policyDigest",
      "resources",
      "endpoints",
      "artifacts",
    )
  )
    return false;
  const { toolchain, resources, endpoints, artifacts } = value;
  if (
    value.lockVersion !== 1 ||
    value.irVersion !== 1 ||
    value.configSchemaVersion !== 1 ||
    !matches(value.generationInputDigest, sha) ||
    !matches(value.policyDigest, sha) ||
    !fields(toolchain, "frontspan", "parser", "emitter", "formatter") ||
    !Object.values(toolchain).every(
      (item) =>
        typeof item === "string" &&
        item.length <= 64 &&
        pinnedVersion.test(item),
    ) ||
    !object(resources) ||
    !object(endpoints) ||
    !object(artifacts)
  )
    return false;
  for (const [id, resource] of Object.entries(resources)) {
    if (
      !resourceSlug(id) ||
      !fields(
        resource,
        "sourceVersion",
        "rawDigest",
        "sourceDigest",
        "snapshotDigest",
      ) ||
      resource.sourceVersion !== "2.0" ||
      !matches(resource.rawDigest, sha) ||
      !matches(resource.sourceDigest, sha) ||
      !matches(resource.snapshotDigest, sha)
    )
      return false;
  }
  for (const [id, endpoint] of Object.entries(endpoints)) {
    if (
      !endpointId.test(id) ||
      !fields(endpoint, "sourceOperationId", "exposedDigest") ||
      !operationRef(endpoint.sourceOperationId, resources) ||
      !matches(endpoint.exposedDigest, sha)
    )
      return false;
  }
  const graph: PlannedArtifact[] = [];
  for (const [path, artifact] of Object.entries(artifacts)) {
    if (
      !path.endsWith(".ts") ||
      !fields(artifact, "kind", "owners", "digest") ||
      typeof artifact.kind !== "string" ||
      !kinds.has(artifact.kind as PlannedArtifact["kind"]) ||
      !owners(artifact.owners, endpoints) ||
      !matches(artifact.digest, sha)
    )
      return false;
    graph.push({
      path,
      kind: artifact.kind as PlannedArtifact["kind"],
      owners: artifact.owners,
      dependencies: [],
    });
  }
  const errors = new Problems();
  validateArtifactGraph(graph, errors);
  return !errors.any;
}

function failure(
  code: "SYNC_LOCK_INVALID" | "SYNC_LOCK_VERSION",
): Outcome<never> {
  const problems = new Problems();
  problems.report(
    code,
    code === "SYNC_LOCK_VERSION"
      ? "Unsupported baseline lock version."
      : "Expected a canonical v1 baseline lock.",
  );
  return problems.failure();
}

/** Structural validation only. A valid lock never establishes ownership, review, or filesystem trust. */
export function parseBaselineLock(
  text: string,
): Outcome<Readonly<{ lock: BaselineLock; digest: string }>> {
  if (
    text.length > maxLockBytes ||
    utf8Length(text) > maxLockBytes ||
    !text.isWellFormed()
  )
    return failure("SYNC_LOCK_INVALID");
  try {
    const candidate: unknown = JSON.parse(text);
    if (
      object(candidate) &&
      ["lockVersion", "irVersion", "configSchemaVersion"].some(
        (key) =>
          Object.hasOwn(candidate, key) &&
          Number.isSafeInteger(candidate[key]) &&
          candidate[key] !== 1,
      )
    )
      return failure("SYNC_LOCK_VERSION");
    // Equality with the canonical spelling also rejects duplicate names, alternative encodings, and trailing data.
    if (!valid(candidate) || `${canonicalJson(candidate)}\n` !== text)
      return failure("SYNC_LOCK_INVALID");
    return {
      ok: true,
      value: { lock: candidate, digest: sha256(text) },
      diagnostics: [],
    };
  } catch {
    return failure("SYNC_LOCK_INVALID");
  }
}

/** Derive a relative lookup key. The caller still owes authority and an exact-byte check before use. */
export function snapshotPath(
  resourceId: string,
  digest: string,
): string | undefined {
  if (!resourceSlug(resourceId) || !sha.test(digest)) return;
  return `${snapshotRoot}/${resourceId}/${digest.slice(7)}.json`;
}

/** Shape validation still requires intersection with the independently validated configured root. */
export function withinGeneratedRoot(
  path: string,
  generatedRoot: string,
): boolean {
  return (
    safeGeneratedPath(generatedRoot) &&
    safeGeneratedPath(path) &&
    path.startsWith(`${generatedRoot}/`)
  );
}
