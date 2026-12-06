import { captureSyncConfig, syncConfigOptions } from "./config-plan.js";
import type { EffectiveConfigOptions } from "./config-service.js";
import {
  isProjectPath,
  openProject,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  pathsOverlap,
  sha256Digest,
  encodeUtf8,
  decodeUtf8,
} from "./config-io.mjs";
import type { Json } from "./ir-types.js";
import { parseStrictJson } from "./strict-json.js";
import {
  applySyncTransaction,
  prepareSyncTransaction,
  previewSyncTransactionRecovery,
  recoverSyncTransaction,
} from "./sync-journal.mjs";

const baseline = "frontspan/frontspan.lock.json";
const store = "frontspan/contracts/.snapshots";
const sha = /^sha256:[a-f0-9]{64}$/u;
const slug = /^[a-z][a-z0-9-]{0,62}$/u;
const semver = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const method = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/u;
const endpointId = /^[a-z][a-z0-9-]{0,62}\.[a-z][a-z0-9-]{0,62}$/u;
const severity = ["metadata-only", "compatible", "review-required", "breaking"];
const hash = (text: string) => sha256Digest(encodeUtf8(text));
const fold = (value: string) =>
  value.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
type Row = Record<string, Json>;
type Capture = Awaited<ReturnType<typeof captureSyncConfig>>;

export type SyncApplyReceipt = Awaited<
  ReturnType<typeof prepareSyncTransaction>
>;
export type SyncPlanEvidence = Readonly<{
  planText: string;
  nextLockText: string;
  nextArtifacts: Readonly<Record<string, string>>;
}>;
type SyncRefusal = Readonly<{ ok: false; code: string }>;
type SyncRecoveryAction = "rollback" | "discard" | "cleanup";
type Recapture = () => SyncPlanEvidence | Promise<SyncPlanEvidence>;

function requireEvidence(test: unknown): asserts test {
  if (!test) throw new Error("Invalid sync evidence");
}
function map(value: unknown): Row {
  requireEvidence(
    value !== null && typeof value === "object" && !Array.isArray(value),
  );
  return value as Row;
}
function row(value: unknown, ...keys: string[]) {
  const data = map(value);
  requireEvidence(
    Object.keys(data).length === keys.length &&
      keys.every((key) => Object.hasOwn(data, key)),
  );
  return data;
}
function text(value: unknown, pattern?: RegExp): string {
  requireEvidence(
    typeof value === "string" &&
      value.isWellFormed() &&
      (!pattern || pattern.test(value)),
  );
  return value;
}
function ordered(values: string[]) {
  requireEvidence(values.every((value, i) => i === 0 || values[i - 1] < value));
}
function list(value: unknown): Json[] {
  requireEvidence(Array.isArray(value) && value.length <= 4096);
  return value as Json[];
}
function canonical(value: Json): string {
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
function exact(input: string, lf: boolean, max: number): Row {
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
function projectPath(value: unknown): string {
  const path = text(value);
  requireEvidence(
    isProjectPath(path) &&
      !fold(path)
        .split("/")
        .some((part) => part.startsWith(".") || part === "node_modules"),
  );
  return path;
}
function lock(
  textBytes: string,
  { config }: Capture,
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

async function verifiedSnapshots(
  current: Capture,
  resources: Row,
  lockBytes: number,
) {
  const pins: Row[] = [];
  const reader = await openProject(current.project.root);
  requireEvidence(reader.identity === current.project.identity);
  let total = current.authoredBytes + lockBytes;
  requireEvidence(total <= MAX_TOTAL_BYTES);
  for (const resourceId of Object.keys(resources).sort()) {
    const snapshotDigest = text(map(resources[resourceId]).snapshotDigest, sha);
    const file = `${store}/${resourceId}/${snapshotDigest.slice(7)}.json`;
    const bytes = await reader.readBytes(file, true);
    total += bytes.length;
    requireEvidence(
      total <= MAX_TOTAL_BYTES && sha256Digest(bytes) === snapshotDigest,
    );
    pins.push({ resourceId, snapshotDigest });
  }
  return pins;
}
function sameData(a: Json, b: Json) {
  return canonical(a) === canonical(b);
}
function records(plan: Row) {
  const changes = list(plan.changes);
  let strongest = 0;
  const ids = changes.map((value) => {
    const change = row(value, "id", "boundary", "kind", "severity");
    requireEvidence(
      ["source", "exposed", "public", "artifact", "context"].includes(
        text(change.boundary),
      ),
    );
    text(change.kind, /^[a-z][a-z0-9-]{0,63}$/u);
    const rank = severity.indexOf(text(change.severity));
    requireEvidence(rank >= 0);
    strongest = Math.max(strongest, rank);
    return text(change.id, sha);
  });
  ordered(ids);
  requireEvidence(severity[strongest] === plan.classification);
  const impact = row(plan.impact, "endpoints", "artifacts");
  ordered(
    list(impact.endpoints).map((value) =>
      text(value, /^[a-z][a-z0-9-]{0,62}\.[a-z][a-z0-9-]{0,62}$/u),
    ),
  );
  ordered(list(impact.artifacts).map(projectPath));
}
function snapshotEvidence(value: SyncPlanEvidence) {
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
  const output = new Map<string, string>();
  let total = 0;
  const data = map(nextArtifacts);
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
  return {
    planText: text(planText),
    nextLockText: text(nextLockText),
    nextArtifacts: output,
  };
}

async function admit(
  current: Capture,
  expected: string,
  evidence: ReturnType<typeof snapshotEvidence>,
  options: EffectiveConfigOptions,
) {
  const plan = row(
    exact(evidence.planText, false, 2 * MAX_FILE_BYTES),
    "kind",
    "version",
    "baseConfigRevision",
    "generatedRoot",
    "lock",
    "candidateSnapshots",
    "generation",
    "classification",
    "changes",
    "impact",
    "artifacts",
  );
  requireEvidence(
    hash(evidence.planText) === expected &&
      plan.kind === "frontspan.sync-plan" &&
      plan.version === 1 &&
      plan.baseConfigRevision === current.revision,
  );
  const root = projectPath(plan.generatedRoot);
  const { paths, resources } = current.config;
  requireEvidence(
    root === paths.generated &&
      ![
        "frontspan.config.json",
        baseline,
        "frontspan/contracts",
        "frontspan/modules",
        "frontspan/resources",
        "frontspan/endpoints",
        "frontspan/environments",
        paths.resources,
        paths.endpoints,
        paths.environments,
        ...options.evidence.map(({ packageDirectory }) => packageDirectory),
        ...resources.flatMap(({ value }) =>
          value.contract.kind === "file" ? [value.contract.path] : [],
        ),
      ].some((path) => pathsOverlap(root, path)),
  );
  records(plan);
  const pair = row(plan.lock, "oldDigest", "nextDigest");
  const reader = await openProject(current.project.root);
  requireEvidence(reader.identity === current.project.identity);
  const oldBytes = await reader.readBytes(baseline, true);
  const next = lock(evidence.nextLockText, current, true);
  const nextBytes = encodeUtf8(evidence.nextLockText);
  requireEvidence(
    sha256Digest(oldBytes) === text(pair.oldDigest, sha) &&
      sha256Digest(nextBytes) === text(pair.nextDigest, sha),
  );
  const old = lock(decodeUtf8(oldBytes), current, false);
  const generation = row(
    plan.generation,
    "configDigest",
    "generationInputDigest",
    "policyDigest",
    "toolchain",
  );
  text(generation.configDigest, sha);
  requireEvidence(
    generation.generationInputDigest === next.data.generationInputDigest &&
      generation.policyDigest === next.data.policyDigest &&
      sameData(generation.toolchain, next.data.toolchain),
  );
  // Policy/toolchain changes use a separate reviewed migration, not this writer.
  requireEvidence(
    old.data.policyDigest === next.data.policyDigest &&
      sameData(old.data.toolchain, next.data.toolchain),
  );
  requireEvidence(
    sameData(
      plan.candidateSnapshots,
      await verifiedSnapshots(current, next.resources, nextBytes.length),
    ),
  );
  const pathsUnion = [
    ...new Set([...Object.keys(old.artifacts), ...Object.keys(next.artifacts)]),
  ].sort();
  const keys = new Set(pathsUnion.map(fold));
  requireEvidence(
    pathsUnion.length < 1024 &&
      keys.size === pathsUnion.length &&
      evidence.nextArtifacts.size === Object.keys(next.artifacts).length,
  );
  const rows = list(plan.artifacts);
  requireEvidence(rows.length === pathsUnion.length);
  const entries = pathsUnion.map((file, i) => {
    const data = row(rows[i], "path", "old", "next");
    requireEvidence(
      projectPath(file).startsWith(`${root}/`) &&
        file.endsWith(".ts") &&
        data.path === file,
    );
    const key = fold(file);
    for (
      let slash = key.indexOf("/");
      slash !== -1;
      slash = key.indexOf("/", slash + 1)
    )
      requireEvidence(!keys.has(key.slice(0, slash)));
    const before = old.artifacts[file] ?? null,
      after = next.artifacts[file] ?? null;
    requireEvidence(sameData(data.old, before) && sameData(data.next, after));
    const content = evidence.nextArtifacts.get(file);
    requireEvidence(
      after === null
        ? content === undefined
        : content !== undefined && hash(content) === map(after).digest,
    );
    return {
      file,
      beforeDigest: before === null ? null : text(map(before).digest, sha),
      after: content ?? null,
    };
  });
  entries.push({
    file: baseline,
    beforeDigest: text(pair.oldDigest, sha),
    after: evidence.nextLockText,
  });
  return {
    entries,
    next: next.resources,
    nextDigest: pair.nextDigest,
    snapshotPins: plan.candidateSnapshots,
    nextLockSize: nextBytes.length,
  };
}

function refusal(error: unknown): SyncRefusal {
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

/** The caller is the trusted Sync orchestrator, not a source of path authority. */
export async function prepareSyncApply(
  projectRoot: string,
  options: EffectiveConfigOptions,
  approvedPlanDigest: string,
  recapture: Recapture,
) {
  try {
    text(approvedPlanDigest, sha);
    requireEvidence(typeof recapture === "function");
    const opts = syncConfigOptions(options);
    const evidence = snapshotEvidence(await recapture());
    const current = await captureSyncConfig(projectRoot, opts);
    const prepared = await admit(current, approvedPlanDigest, evidence, opts);
    const verify = async (before: boolean) => {
      const live = await captureSyncConfig(projectRoot, opts);
      const pins = await verifiedSnapshots(
        live,
        prepared.next,
        prepared.nextLockSize,
      );
      const reader = await openProject(live.project.root);
      requireEvidence(reader.identity === live.project.identity);
      return (
        live.authoredRevision === current.authoredRevision &&
        sameData(pins, prepared.snapshotPins) &&
        (before
          ? live.revision === current.revision
          : sha256Digest(await reader.readBytes(baseline, true)) ===
            prepared.nextDigest)
      );
    };
    const receipt = await prepareSyncTransaction(
      projectRoot,
      prepared.entries,
      async () => {
        const repeated = snapshotEvidence(await recapture());
        const live = await captureSyncConfig(projectRoot, opts);
        const next = await admit(live, approvedPlanDigest, repeated, opts);
        return (
          live.revision === current.revision &&
          repeated.planText === evidence.planText &&
          sameData(next.entries, prepared.entries)
        );
      },
      () => verify(false),
      () => verify(true),
    );
    return { ok: true as const, receipt };
  } catch (error) {
    return refusal(error);
  }
}

export async function applySyncPlan(
  projectRoot: string,
  receipt: SyncApplyReceipt,
) {
  try {
    return {
      ok: true as const,
      ...(await applySyncTransaction(projectRoot, receipt)),
    };
  } catch (error) {
    return refusal(error);
  }
}

export async function previewSyncRecovery(
  projectRoot: string,
  receipt: SyncApplyReceipt,
): Promise<
  | SyncRefusal
  | Readonly<{ ok: true; action: SyncRecoveryAction; stateDigest: string }>
> {
  try {
    return {
      ok: true as const,
      ...(await previewSyncTransactionRecovery(projectRoot, receipt)),
    };
  } catch (error) {
    return refusal(error);
  }
}

export async function applySyncRecovery(
  projectRoot: string,
  receipt: SyncApplyReceipt,
  expectedStateDigest: string,
): Promise<SyncRefusal | Readonly<{ ok: true; action: SyncRecoveryAction }>> {
  try {
    return {
      ok: true as const,
      ...(await recoverSyncTransaction(
        projectRoot,
        receipt,
        expectedStateDigest,
      )),
    };
  } catch (error) {
    return refusal(error);
  }
}
