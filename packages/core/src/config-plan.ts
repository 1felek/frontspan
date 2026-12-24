import {
  ConfigIoError,
  decodeUtf8,
  encodeUtf8,
  isProjectPath,
  MAX_DIRECTORY_ENTRIES,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  openProject,
  pathsOverlap,
  sha256Digest,
} from "./config-io.mjs";
import {
  ConfigFailure,
  loadAuthoredView,
  validatedPresets,
  type EffectiveConfigOptions,
} from "./config-service.js";
import type { ConfigDiagnostic, LoadedConfig } from "./config-types.js";
import { evaluatePolicy, PolicyError } from "./effective-policy.js";
import {
  maxPresets,
  PresetInstallError,
  readVerifiedPresets,
} from "./preset-install.js";
import { parseStrictJson, StrictJsonError } from "./strict-json.js";

const lockFile = "frontspan/frontspan.lock.json";
const snapshots = "frontspan/contracts/.snapshots";
const rootFile = "frontspan.config.json";
const hashText = (text: string) => sha256Digest(encodeUtf8(text));
const framed = (value: unknown) => hashText(JSON.stringify(value));
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const slug = /^[a-z][a-z0-9-]{0,62}$/u;
type FailureReason =
  | "invalid-request"
  | "stale"
  | "invalid-plan"
  | "unsupported-layout"
  | "unsupported-migration"
  | "invalid-config";
class PlanError extends Error {
  constructor(
    readonly reason: FailureReason,
    readonly currentRevision?: string,
  ) {
    super(reason);
  }
}
function reject(reason: FailureReason = "invalid-request"): never {
  throw new PlanError(reason);
}
function failure(error: unknown): {
  ok: false;
  reason: FailureReason;
  diagnostics?: readonly ConfigDiagnostic[];
  code?: string;
  currentRevision?: string;
} {
  if (error instanceof PlanError)
    return {
      ok: false,
      reason: error.reason,
      ...(error.currentRevision
        ? { currentRevision: error.currentRevision }
        : {}),
    };
  if (error instanceof ConfigFailure)
    return {
      ok: false,
      reason: "invalid-config",
      diagnostics: [error.diagnostic],
    };
  if (
    error instanceof PresetInstallError ||
    error instanceof PolicyError ||
    error instanceof ConfigIoError ||
    error instanceof StrictJsonError
  )
    return { ok: false, reason: "invalid-config", code: error.code };
  // Native IO errors can carry paths; do not return them to callers.
  return { ok: false, reason: "invalid-config" };
}

// Copy only own data properties before any await. In particular, never spread a
// caller object into a trusted plan or invoke a caller-provided getter/iterator.
function record(input: unknown, keys: readonly string[]) {
  if (
    !input ||
    typeof input !== "object" ||
    (Object.getPrototypeOf(input) !== null &&
      Object.getPrototypeOf(input) !== Object.prototype)
  )
    reject();
  const copy: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || !keys.includes(key)) reject();
    const d = Object.getOwnPropertyDescriptor(input, key);
    if (!d || !Object.hasOwn(d, "value")) reject();
    copy[key] = d.value;
  }
  return copy;
}
function array<T>(
  input: unknown,
  max: number,
  copy: (item: unknown) => T,
): T[] {
  if (
    !Array.isArray(input) ||
    input.length > max ||
    Reflect.ownKeys(input).length !== input.length + 1
  )
    reject();
  const result: T[] = [];
  for (let i = 0; i < input.length; i++) {
    const d = Object.getOwnPropertyDescriptor(input, i);
    if (!d || !Object.hasOwn(d, "value")) reject();
    result.push(copy(d.value));
  }
  return result;
}
function projectPath(v: unknown): string {
  return typeof v === "string" && isProjectPath(v) ? v : reject();
}
function digest(v: unknown): string {
  return typeof v === "string" && digestPattern.test(v) ? v : reject();
}
function context(input: unknown): EffectiveConfigOptions {
  const o = record(input, ["evidence", "profile", "environmentProfile"]);
  function profile(v: unknown) {
    return v === undefined || (typeof v === "string" && slug.test(v))
      ? v
      : reject();
  }
  const p = profile(o.profile),
    env = profile(o.environmentProfile);
  if (p !== undefined && env !== undefined && p !== env)
    throw new PolicyError("CFG_PROFILE_INVALID");
  const evidence = array(o.evidence, maxPresets, (item) => {
    const e = record(item, [
      "package",
      "version",
      "expectedDigest",
      "packageDirectory",
    ]);
    if (
      typeof e.package !== "string" ||
      typeof e.version !== "string" ||
      e.package.length > 1024 ||
      e.version.length > 1024
    )
      reject();
    return {
      package: e.package,
      version: e.version,
      packageDirectory: projectPath(e.packageDirectory),
      expectedDigest: digest(e.expectedDigest),
    };
  });
  return { evidence, profile: p, environmentProfile: env };
}

interface RequestedEdit {
  readonly file: string;
  readonly expectedDigest: string;
  readonly text: string;
}
interface EditRequest {
  readonly baseRevision: string;
  readonly edits: readonly RequestedEdit[];
}
interface MigrationRequest {
  readonly baseRevision: string;
  readonly targetVersion: number;
}
function editRequest(input: unknown) {
  const r = record(input, ["baseRevision", "edits"]);
  let total = 0;
  const edits = array(r.edits, MAX_DIRECTORY_ENTRIES + 1, (item) => {
    const e = record(item, ["file", "expectedDigest", "text"]);
    if (
      typeof e.text !== "string" ||
      e.text.length > MAX_FILE_BYTES ||
      !e.text.isWellFormed()
    )
      reject();
    const length = encodeUtf8(e.text).length;
    if (length > MAX_FILE_BYTES || (total += length) > MAX_TOTAL_BYTES)
      reject();
    return {
      file: projectPath(e.file),
      expectedDigest: digest(e.expectedDigest),
      text: e.text,
    };
  });
  return { baseRevision: digest(r.baseRevision), edits };
}

type Project = Awaited<ReturnType<typeof openProject>>;
type View = Pick<Project, "read" | "list" | "checkPath">;
const folded = (s: string) => s.normalize("NFC").toLowerCase();
function guardPath(file: string, options: EffectiveConfigOptions) {
  if (
    !isProjectPath(file) ||
    folded(file)
      .split("/")
      .some((p) => p.startsWith(".") || p === "node_modules") ||
    options.evidence.some((e) => pathsOverlap(e.packageDirectory, file))
  )
    throw new ConfigIoError("CFG_INVALID_PATH");
}
function guardAuthored(file: string, options: EffectiveConfigOptions) {
  guardPath(file, options);
  if (
    file !== rootFile &&
    (!file.startsWith("frontspan/") ||
      pathsOverlap(file, "frontspan/contracts") ||
      pathsOverlap(file, lockFile) ||
      ["package.json", "package-lock.json", "npm-shrinkwrap.json"].includes(
        folded(file).split("/").at(-1)!,
      ))
  )
    throw new ConfigIoError("CFG_INVALID_PATH");
}
function documents(config: LoadedConfig) {
  return [
    { file: config.root.file, kind: "root", id: "root" },
    ...config.resources.map(({ file, value }) => ({
      file,
      kind: "resource",
      id: value.id,
    })),
    ...config.endpoints.map(({ file, value }) => ({
      file,
      kind: "endpoint",
      id: value.id,
    })),
    ...config.environments.map(({ file, value }) => ({
      file,
      kind: "environment",
      id: value.name,
    })),
  ].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}
async function load(view: View) {
  const result = await loadAuthoredView(async () => view);
  if (!result.ok) throw new ConfigFailure(result.diagnostics[0]);
  return result.config;
}
function checked<T>(map: Map<string, T>, key: string): T {
  if (!map.has(key)) throw new ConfigIoError("CFG_INVALID_PATH");
  return map.get(key)!;
}

// Only read a lock-pinned snapshot in the fixed, content-addressed v1 store.
// Do not follow a path from an artifact, authored contract, URL or snapshot.
async function snapshotState(
  project: Project,
  config: LoadedConfig,
  read: (file: string) => Promise<Uint8Array>,
) {
  if (!(await project.checkPath(lockFile, "file"))) return;
  const bytes = await read(lockFile);
  const lock = parseStrictJson(decodeUtf8(bytes));
  if (
    !lock ||
    typeof lock !== "object" ||
    !("lockVersion" in lock) ||
    lock.lockVersion !== 1 ||
    !("resources" in lock) ||
    !lock.resources ||
    typeof lock.resources !== "object" ||
    Array.isArray(lock.resources)
  )
    reject("unsupported-layout");
  const ids = new Set(config.resources.map(({ value }) => value.id));
  for (const [id, resource] of Object.entries(lock.resources)) {
    if (
      !ids.has(id) ||
      !slug.test(id) ||
      !resource ||
      typeof resource.snapshotDigest !== "string" ||
      !digestPattern.test(resource.snapshotDigest)
    )
      reject("unsupported-layout");
    const expected: string = resource.snapshotDigest;
    const path = `${snapshots}/${id}/${expected.slice(7)}.json`;
    if (sha256Digest(await read(path)) !== expected) reject("invalid-config");
  }
}

async function capture(
  project: Project,
  options: EffectiveConfigOptions,
  forSync = false,
  baselineMode: "read" | "absent" | "authored-only" = "read",
) {
  const files = new Map<string, string>();
  const hashes = new Map<string, string>();
  const listings = new Map<string, string[]>();
  const checks = new Map<string, boolean>();
  const seen = new Set<string>();
  let bytes = 0;
  async function read(file: string, singleLink = true) {
    const key = folded(file);
    if (seen.has(key)) reject("unsupported-layout");
    seen.add(key);
    const data = await project.readBytes(file, singleLink);
    hashes.set(file, sha256Digest(data));
    bytes += data.length;
    return data;
  }
  const config = await load({
    async checkPath(file, type) {
      guardPath(file, options);
      const value = await project.checkPath(file, type);
      checks.set(`${type}:${file}`, value);
      return value;
    },
    async list(file, optional) {
      guardAuthored(file, options);
      const names = await project.list(file, optional);
      if (new Set(names.map(folded)).size !== names.length)
        throw new ConfigIoError("CFG_INVALID_PATH");
      listings.set(file, names);
      return names;
    },
    async read(file) {
      guardAuthored(file, options);
      const text = decodeUtf8(await read(file));
      files.set(file, text);
      return text;
    },
  });
  const presets = validatedPresets(
    await readVerifiedPresets(
      project.root,
      config.root.value.presets ?? [],
      options.evidence,
      async () => ({ readBytes: (file) => read(file, false) }),
    ),
  );
  const effective = evaluatePolicy(
    config,
    presets,
    options.profile ?? options.environmentProfile,
  );
  const syncAuthoredRevision = forSync
    ? framed([
        "frontspan.sync-authored-revision.v1",
        options,
        [...hashes.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      ])
    : undefined;
  const authoredBytes = bytes;
  if (baselineMode === "read") await snapshotState(project, config, read);
  if (baselineMode === "absent" && (await project.checkPath(lockFile, "file")))
    reject("unsupported-layout");
  const docs = Object.freeze(
    documents(config).map((d) =>
      Object.freeze({ ...d, digest: checked(hashes, d.file) }),
    ),
  );
  const revisionFor = (replacements: ReadonlyMap<string, string>) =>
    framed([
      "frontspan.config-revision.v1",
      options,
      [...hashes.keys()]
        .sort()
        .map((file) => [file, replacements.get(file) ?? hashes.get(file)]),
    ]);
  function overlay(replacements: Map<string, string>): View {
    return {
      async read(file) {
        return replacements.get(file) ?? checked(files, file);
      },
      async list(file) {
        return checked(listings, file);
      },
      async checkPath(file, type) {
        return checked(checks, `${type}:${file}`);
      },
    };
  }
  return {
    config,
    docs,
    syncAuthoredRevision,
    authoredBytes,
    revision: revisionFor(new Map()),
    revisionFor,
    files,
    bytes,
    overlay,
    presets,
    effective,
  };
}

// Sync's private adapter reuses the config writer's checked capture and option copy.
export function syncConfigOptions(options: EffectiveConfigOptions) {
  return context(options);
}

export function captureSyncConfig(
  projectRoot: string,
  options: EffectiveConfigOptions,
) {
  return captureGenerationConfig(projectRoot, options, "read");
}

export function captureFirstGenerationConfig(
  projectRoot: string,
  options: EffectiveConfigOptions,
  baselineMode: "absent" | "authored-only",
) {
  return captureGenerationConfig(projectRoot, options, baselineMode);
}

async function captureGenerationConfig(
  projectRoot: string,
  options: EffectiveConfigOptions,
  baselineMode: "read" | "absent" | "authored-only",
) {
  const project = await openProject(projectRoot);
  const state = await capture(project, options, true, baselineMode);
  return {
    config: state.config,
    revision: state.revision,
    authoredRevision: state.syncAuthoredRevision!,
    authoredBytes: state.authoredBytes,
    effective: state.effective,
    project,
  };
}

export async function inspectRevision(
  projectRoot: string,
  options: EffectiveConfigOptions,
) {
  try {
    const opts = context(options);
    const base = await capture(await openProject(projectRoot), opts);
    return Object.freeze({
      ok: true,
      revision: base.revision,
      documents: base.docs,
    } as const);
  } catch (error) {
    return failure(error);
  }
}

type TrustedEdit = Readonly<{ file: string; before: string; after: string }>;
type Change = Readonly<{
  file: string;
  kind: string;
  id: string;
  beforeDigest: string;
  afterDigest: string;
}>;
interface ConfigPlan {
  readonly planVersion: 1;
  readonly kind: "edit" | "migration";
  readonly baseRevision: string;
  readonly resultRevision: string;
  readonly digest: string;
  readonly changes: readonly Change[];
}
const registry = new WeakMap<
  ConfigPlan,
  {
    root: string;
    identity: string;
    contextDigest: string;
    edits: readonly TrustedEdit[];
  }
>();

async function preview(
  root: string,
  opts: EffectiveConfigOptions,
  request: EditRequest,
  kind: ConfigPlan["kind"],
) {
  const project = await openProject(root);
  const base = await capture(project, opts);
  if (base.revision !== request.baseRevision)
    throw new PlanError("stale", base.revision);
  const byFile = new Map(base.docs.map((d) => [d.file, d]));
  const replacements = new Map<string, string>();
  let size = base.bytes;
  for (const e of request.edits) {
    const doc = byFile.get(e.file);
    if (!doc || replacements.has(e.file)) reject();
    if (doc.digest !== e.expectedDigest)
      throw new PlanError("stale", base.revision);
    size +=
      encodeUtf8(e.text).length -
      encodeUtf8(checked(base.files, e.file)).length;
    replacements.set(e.file, e.text);
  }
  if (size > MAX_TOTAL_BYTES) reject();
  const config = await load(base.overlay(replacements));
  // Never change identities, layout, local input paths or the ordered pins in
  // a replacement. Configured root directories can already exist in the view.
  const pins = (c: LoadedConfig) =>
    (c.root.value.presets ?? []).map((p) => [p.package, p.version]);
  const localInputs = (c: LoadedConfig) =>
    c.resources.map((r) =>
      r.value.contract.kind === "file" ? r.value.contract.path : null,
    );
  const scope = (c: LoadedConfig) =>
    framed([documents(c), c.paths, pins(c), localInputs(c)]);
  if (scope(config) !== scope(base.config)) reject("unsupported-layout");
  evaluatePolicy(config, base.presets, opts.profile ?? opts.environmentProfile);
  const edits: TrustedEdit[] = [];
  const changes: Change[] = [];
  for (const { file, kind: docKind, id, digest: beforeDigest } of base.docs) {
    const after = replacements.get(file);
    const before = checked(base.files, file);
    if (after === undefined || after === before) continue;
    edits.push(Object.freeze({ file, before, after }));
    changes.push(
      Object.freeze({
        file,
        kind: docKind,
        id,
        beforeDigest,
        afterDigest: hashText(after),
      }),
    );
  }
  const summary = {
    planVersion: 1,
    kind,
    baseRevision: base.revision,
    resultRevision: base.revisionFor(
      new Map(changes.map((c) => [c.file, c.afterDigest])),
    ),
    changes: Object.freeze(changes),
  } as const;
  const plan = Object.freeze({
    ...summary,
    digest: framed(["frontspan.config-plan.v1", summary]),
  });
  registry.set(plan, {
    root: project.root,
    identity: project.identity,
    contextDigest: framed(opts),
    edits: Object.freeze(edits),
  });
  return Object.freeze({ ok: true, plan } as const);
}
export async function previewConfigEdit(
  projectRoot: string,
  options: EffectiveConfigOptions,
  request: EditRequest,
) {
  try {
    return await preview(
      projectRoot,
      context(options),
      editRequest(request),
      "edit",
    );
  } catch (error) {
    return failure(error);
  }
}
export async function previewMigration(
  projectRoot: string,
  options: EffectiveConfigOptions,
  request: MigrationRequest,
) {
  try {
    const r = record(request, ["baseRevision", "targetVersion"]);
    if (r.targetVersion !== 1) reject("unsupported-migration");
    return await preview(
      projectRoot,
      context(options),
      { baseRevision: digest(r.baseRevision), edits: [] },
      "migration",
    );
  } catch (error) {
    return failure(error);
  }
}

/** Internal transaction boundary. A digest or serialized summary alone is not authority. */
export async function resolveConfigPlan(
  projectRoot: string,
  options: EffectiveConfigOptions,
  plan: ConfigPlan,
  expectedPlanDigest: string,
) {
  const saved = registry.get(plan);
  if (!saved || plan.digest !== expectedPlanDigest) reject("invalid-plan");
  const { root, identity, contextDigest, edits } = saved;
  async function verify(expectedRevision: string) {
    try {
      const opts = context(options);
      if (framed(opts) !== contextDigest) reject("invalid-plan");
      const project = await openProject(projectRoot);
      if (project.root !== root || project.identity !== identity)
        reject("invalid-plan");
      const base = await capture(project, opts);
      if (
        base.revision !== expectedRevision ||
        framed(context(options)) !== contextDigest
      )
        throw new PlanError("stale", base.revision);
    } catch (error) {
      if (error instanceof PlanError) throw error;
      reject("stale");
    }
  }
  const revalidate = () => verify(plan.baseRevision);
  await revalidate();
  return Object.freeze({
    root,
    edits,
    revalidate,
    verifyResult: () => verify(plan.resultRevision),
  });
}
