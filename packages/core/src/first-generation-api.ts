// Private experimental producer composition only. No package export. Nothing
// in the checkout (including a lock or approved digest) grants eligibility.
import {
  captureFirstGenerationConfig,
  syncConfigOptions,
} from "./config-plan.js";
import type { EffectiveConfigOptions } from "./config-service.js";
import { encodeUtf8, MAX_TOTAL_BYTES, pathsOverlap } from "./config-io.mjs";
import {
  canonical,
  hash,
  list,
  map,
  parseLock,
  projectPath,
  refusal,
  requireEvidence,
  sha,
  snapshotArtifacts,
  text,
} from "./generation-evidence.js";
import {
  applyFirstGenerationTransaction,
  captureFirstGenerationInput,
  observeFirstGenerationTargets,
  observeFirstGenerationWriter,
  prepareFirstGenerationTransaction,
  previewFirstGenerationTransactionRecovery,
  recoverFirstGenerationTransaction,
} from "./sync-journal.mjs";

const baseline = "frontspan/frontspan.lock.json";
const snapshotStore = "frontspan/contracts/.snapshots";

type Project = Awaited<ReturnType<typeof observeFirstGenerationWriter>>;
export type FirstGenerationReceipt = Awaited<
  ReturnType<typeof prepareFirstGenerationTransaction>
>;
export type FirstGenerationGrant = Readonly<{
  authorityDigest: string;
  baseConfigRevision: string;
  endpointId: string;
  rawDigest: string;
  snapshotDigest: string;
}>;
export type FirstGenerationAuthorityRequest = Readonly<{
  phase: "preview" | "prepare" | "apply";
  root: string;
  projectBinding: string;
  approvedPlanDigest: string | null;
}>;
// Only the private trusted composition can supply these callbacks. The verifier
// independently authenticates the scoped grant and checkout and, on "apply",
// durably claims the original approved attempt outside the checkout. Returning
// a data record or echoing the plan is not an implementation of that verifier.
export type VerifyFirstGenerationAuthority = (
  request: FirstGenerationAuthorityRequest,
) => FirstGenerationGrant | null | Promise<FirstGenerationGrant | null>;
export type FirstGenerationEvidence = Readonly<{
  configDigest: string;
  nextLockText: string;
  nextArtifacts: Readonly<Record<string, string>>;
}>;
// Import must pin the actual bounded bytes before decode; verify the authorized
// snapshot's projection and exact pinned types-only replay before returning.
export type RecaptureFirstGeneration = (
  grant: FirstGenerationGrant,
  inputs: Readonly<{
    root: string;
    rawPath: string;
    snapshotPath: string;
    snapshotBytes: Uint8Array;
    generatedRoot: string;
    config: Capture["config"];
    effective: Capture["effective"];
  }>,
) => FirstGenerationEvidence | Promise<FirstGenerationEvidence>;

type Capture = Awaited<ReturnType<typeof captureFirstGenerationConfig>>;
const same = (
  a: Parameters<typeof canonical>[0],
  b: Parameters<typeof canonical>[0],
) => canonical(a) === canonical(b);

function dataRecord(
  value: unknown,
  keys?: readonly string[],
): Record<string, unknown> {
  requireEvidence(
    value !== null &&
      typeof value === "object" &&
      [Object.prototype, null].includes(Object.getPrototypeOf(value)),
  );
  const own = Reflect.ownKeys(value);
  requireEvidence(own.length <= 1024 && (!keys || own.length === keys.length));
  const result: Record<string, unknown> = Object.create(null);
  for (const key of own) {
    requireEvidence(typeof key === "string" && (!keys || keys.includes(key)));
    const field = Object.getOwnPropertyDescriptor(value, key);
    requireEvidence(field?.enumerable && Object.hasOwn(field, "value"));
    result[key] = field.value;
  }
  return result;
}

async function authorize(
  project: Project,
  verify: VerifyFirstGenerationAuthority,
  phase: FirstGenerationAuthorityRequest["phase"],
  approvedPlanDigest: string | null,
): Promise<FirstGenerationGrant> {
  const grant = dataRecord(
    await verify(
      Object.freeze({
        phase,
        root: project.root,
        projectBinding: project.projectBinding,
        approvedPlanDigest,
      }),
    ),
    [
      "authorityDigest",
      "baseConfigRevision",
      "endpointId",
      "rawDigest",
      "snapshotDigest",
    ],
  );
  return Object.freeze({
    authorityDigest: text(grant.authorityDigest, sha),
    baseConfigRevision: text(grant.baseConfigRevision, sha),
    endpointId: text(
      grant.endpointId,
      /^[a-z][a-z0-9-]{0,62}\.[a-z][a-z0-9-]{0,62}$/u,
    ),
    rawDigest: text(grant.rawDigest, sha),
    snapshotDigest: text(grant.snapshotDigest, sha),
  });
}

function scope(
  current: Capture,
  opts: EffectiveConfigOptions,
  grant: FirstGenerationGrant,
) {
  const { config } = current;
  requireEvidence(
    current.revision === grant.baseConfigRevision &&
      config.root.value.modules?.codegen === true &&
      config.endpoints.length === 1,
  );
  const { value: endpoint } = config.endpoints[0];
  const resource = config.resources.find(
    ({ value }) => value.id === endpoint.resourceId,
  )?.value;
  requireEvidence(
    endpoint.id === grant.endpointId && resource?.contract.kind === "file",
  );
  const rawPath = projectPath(resource.contract.path);
  const generatedRoot = projectPath(config.paths.generated);
  requireEvidence(
    ![
      "frontspan.config.json",
      baseline,
      "frontspan/contracts",
      "frontspan/modules",
      "frontspan/resources",
      "frontspan/endpoints",
      "frontspan/environments",
      config.paths.resources,
      config.paths.endpoints,
      config.paths.environments,
      ...opts.evidence.map(({ packageDirectory }) => packageDirectory),
      ...config.resources.flatMap(({ value }) =>
        value.contract.kind === "file" ? [value.contract.path] : [],
      ),
    ].some((path) => pathsOverlap(generatedRoot, path)),
  );
  const snapshotPath = `${snapshotStore}/${resource.id}/${grant.snapshotDigest.slice(7)}.json`;
  return { endpoint, resource, rawPath, snapshotPath, generatedRoot };
}

async function verifyPins(
  project: Project,
  selected: ReturnType<typeof scope>,
  grant: FirstGenerationGrant,
) {
  const raw = await captureFirstGenerationInput(
    project.root,
    project.projectBinding,
    selected.rawPath,
  );
  const snapshot = await captureFirstGenerationInput(
    project.root,
    project.projectBinding,
    selected.snapshotPath,
  );
  requireEvidence(
    raw.digest === grant.rawDigest && snapshot.digest === grant.snapshotDigest,
  );
  return { size: raw.size + snapshot.size, snapshotBytes: snapshot.bytes };
}

async function capturePlan(
  project: Project,
  opts: EffectiveConfigOptions,
  grant: FirstGenerationGrant,
  recapture: RecaptureFirstGeneration,
) {
  const current = await captureFirstGenerationConfig(
    project.root,
    opts,
    "absent",
  );
  const selected = scope(current, opts, grant);
  const { endpoint, resource, rawPath, snapshotPath, generatedRoot } = selected;
  const sourceOperationId = JSON.stringify([
    resource.id,
    endpoint.source.method,
    endpoint.source.path,
  ]);
  const fileKinds = {
    [`${generatedRoot}/index.ts`]: "barrel",
    [`${generatedRoot}/${endpoint.domain}/index.ts`]: "barrel",
    [`${generatedRoot}/${endpoint.domain}/types.ts`]: "types",
  };
  const files = [...Object.keys(fileKinds).sort(), baseline];
  const parents = await observeFirstGenerationTargets(
    project.root,
    project.projectBinding,
    generatedRoot,
    files,
    0,
  );
  const { snapshotBytes } = await verifyPins(project, selected, grant);

  const evidence = dataRecord(
    await recapture(
      grant,
      Object.freeze({
        root: project.root,
        rawPath,
        snapshotPath,
        snapshotBytes,
        generatedRoot,
        config: current.config,
        effective: current.effective,
      }),
    ),
    ["configDigest", "nextLockText", "nextArtifacts"],
  );
  const nextLockText = text(evidence.nextLockText);
  const next = parseLock(nextLockText, current, true);
  const output = snapshotArtifacts(dataRecord(evidence.nextArtifacts));
  const pin = map(next.resources[resource.id]);
  requireEvidence(
    Object.keys(next.resources).length === 1 &&
      pin.rawDigest === grant.rawDigest &&
      pin.snapshotDigest === grant.snapshotDigest,
  );
  requireEvidence(
    Object.keys(next.artifacts).length === files.length - 1 &&
      output.size === files.length - 1,
  );
  const artifacts = files.slice(0, -1).map((path) => {
    const artifact = map(next.artifacts[path]);
    const kind = fileKinds[path];
    const contents = output.get(path);
    const owners = list(artifact.owners);
    requireEvidence(
      artifact.kind === kind &&
        contents &&
        contents.endsWith("\n") &&
        !contents.startsWith("\uFEFF") &&
        !/[\r\0]/u.test(contents) &&
        hash(contents) === artifact.digest,
    );
    requireEvidence(
      kind === "barrel"
        ? same(owners, [["domain", endpoint.domain]])
        : owners.every(
            (owner) =>
              same(owner, ["endpoint", endpoint.id]) ||
              list(owner)[0] === "schema",
          ) && owners.some((owner) => same(owner, ["endpoint", endpoint.id])),
    );
    return {
      path,
      before: "absent",
      parent: parents[path],
      kind,
      owners,
      digest: artifact.digest,
    };
  });
  const lockDigest = hash(nextLockText);
  const lockSize = encodeUtf8(nextLockText).length;
  const planText = canonical({
    kind: "frontspan.first-generation-plan",
    version: 1,
    authority: grant.authorityDigest,
    project: project.projectBinding,
    baseConfigRevision: current.revision,
    selection: {
      endpointId: endpoint.id,
      resourceId: resource.id,
      method: endpoint.source.method,
      path: endpoint.source.path,
      sourceOperationId,
      exposedDigest: map(map(next.data.endpoints)[endpoint.id]).exposedDigest,
    },
    input: {
      contractPath: rawPath,
      rawDigest: grant.rawDigest,
      snapshotPath,
      snapshotDigest: grant.snapshotDigest,
      sourceDigest: pin.sourceDigest,
    },
    generation: {
      profile: "types",
      generatedRoot,
      toolchain: next.data.toolchain,
      configDigest: text(evidence.configDigest, sha),
      policyDigest: next.data.policyDigest,
      generationInputDigest: next.data.generationInputDigest,
    },
    lock: {
      path: baseline,
      before: "absent",
      parent: parents[baseline],
      digest: lockDigest,
    },
    artifacts,
  });
  const verify = async (prefix: number) => {
    const live = await captureFirstGenerationConfig(
      project.root,
      opts,
      prefix === files.length ? "authored-only" : "absent",
    );
    requireEvidence(
      live.authoredRevision === current.authoredRevision &&
        live.project.identity === current.project.identity,
    );
    const { size } = await verifyPins(project, selected, grant);
    requireEvidence(live.authoredBytes + size + lockSize <= MAX_TOTAL_BYTES);
    if (prefix === files.length) {
      const lock = await captureFirstGenerationInput(
        project.root,
        project.projectBinding,
        baseline,
      );
      requireEvidence(lock.digest === lockDigest);
    }
    requireEvidence(
      same(
        parents,
        await observeFirstGenerationTargets(
          project.root,
          project.projectBinding,
          generatedRoot,
          files,
          prefix,
        ),
      ),
    );
    return true;
  };
  await verify(0);
  return {
    parents,
    planText,
    verify,
    entries: files.map((file) => ({
      file,
      beforeDigest: null,
      after: file === baseline ? nextLockText : output.get(file)!,
    })),
  };
}

async function idle(root: string, original: Project) {
  const live = await observeFirstGenerationWriter(root);
  requireEvidence(live.stateDigest === original.stateDigest);
}

/** Read-only, redacted guard for the private producer's accepted-baseline check. */
export async function observeFirstGenerationState(root: string) {
  try {
    const { stateDigest } = await observeFirstGenerationWriter(root);
    return { ok: true as const, stateDigest };
  } catch (error) {
    return refusal(error);
  }
}

export async function previewFirstGeneration(
  root: string,
  options: EffectiveConfigOptions,
  verifyAuthority: VerifyFirstGenerationAuthority,
  recapture: RecaptureFirstGeneration,
) {
  try {
    const opts = syncConfigOptions(options);
    const project = await observeFirstGenerationWriter(root);
    const grant = await authorize(project, verifyAuthority, "preview", null);
    const plan = await capturePlan(project, opts, grant, recapture);
    await idle(root, project);
    return { ok: true as const, planDigest: hash(plan.planText) };
  } catch (error) {
    return refusal(error);
  }
}

/** Read-only. Caller must exclusively retain the receipt outside the checkout before apply. */
export async function prepareFirstGeneration(
  root: string,
  options: EffectiveConfigOptions,
  approvedPlanDigest: string,
  verifyAuthority: VerifyFirstGenerationAuthority,
  recapture: RecaptureFirstGeneration,
) {
  try {
    text(approvedPlanDigest, sha);
    const opts = syncConfigOptions(options);
    const project = await observeFirstGenerationWriter(root);
    const grant = await authorize(
      project,
      verifyAuthority,
      "prepare",
      approvedPlanDigest,
    );
    const initial = await capturePlan(project, opts, grant, recapture);
    requireEvidence(hash(initial.planText) === approvedPlanDigest);
    await idle(root, project);
    const receipt = await prepareFirstGenerationTransaction(
      root,
      initial.entries,
      async () => {
        const renewed = await authorize(
          project,
          verifyAuthority,
          "apply",
          approvedPlanDigest,
        );
        requireEvidence(same(grant, renewed));
        const fresh = await capturePlan(project, opts, renewed, recapture);
        return (
          fresh.planText === initial.planText &&
          hash(fresh.planText) === approvedPlanDigest
        );
      },
      () => initial.verify(initial.entries.length),
      () => initial.verify(initial.entries.length - 1),
      {
        projectBinding: project.projectBinding,
        planDigest: approvedPlanDigest,
        parents: initial.parents,
      },
    );
    return { ok: true as const, receipt };
  } catch (error) {
    return refusal(error);
  }
}

export async function applyFirstGeneration(
  root: string,
  receipt: FirstGenerationReceipt,
) {
  try {
    return {
      ok: true as const,
      ...(await applyFirstGenerationTransaction(root, receipt)),
    };
  } catch (error) {
    return refusal(error);
  }
}

const safeAborts = new WeakMap<object, FirstGenerationReceipt>();

// Standalone producer only. The signal is not serialized, recoverable, or
// inferred from a diagnostic code or later observation of the writer store.
export async function applyFirstGenerationWithAbort(
  root: string,
  receipt: FirstGenerationReceipt,
) {
  let releasedBeforeStaging = false;
  try {
    return {
      ok: true as const,
      ...(await applyFirstGenerationTransaction(root, receipt, () => {
        releasedBeforeStaging = true;
      })),
    };
  } catch (error) {
    const result = Object.freeze(refusal(error));
    if (releasedBeforeStaging) safeAborts.set(result, receipt);
    return result;
  }
}

export function isVerifiedFirstGenerationAbort(
  result: object,
  receipt: FirstGenerationReceipt,
): boolean {
  return safeAborts.get(result) === receipt;
}

export async function previewFirstGenerationRecovery(
  root: string,
  receipt: FirstGenerationReceipt,
) {
  try {
    return {
      ok: true as const,
      ...(await previewFirstGenerationTransactionRecovery(root, receipt)),
    };
  } catch (error) {
    return refusal(error);
  }
}

export async function recoverFirstGeneration(
  root: string,
  receipt: FirstGenerationReceipt,
  expectedStateDigest: string,
) {
  try {
    return {
      ok: true as const,
      ...(await recoverFirstGenerationTransaction(
        root,
        receipt,
        expectedStateDigest,
      )),
    };
  } catch (error) {
    return refusal(error);
  }
}
