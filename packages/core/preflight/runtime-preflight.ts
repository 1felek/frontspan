// Private R3 ownership boundary. Both locks must come from independently verified
// replay; matching local bytes do not establish acceptance or grant permission.
import {
  canonical,
  hash,
  map,
  parseLock,
  refusal,
  requireEvidence,
  row,
  sha,
  snapshotArtifacts,
  text,
} from "../src/generation-evidence.js";
import {
  observeTransitionWriter,
  observeTransitionTargets,
} from "../src/sync-journal.mjs";

const lock = "frontspan/frontspan.lock.json";
const endpoint = {
  id: "widgets.read",
  resourceId: "widgets",
  source: { method: "GET", path: "/widgets/{id}" },
};
const selection = {
  config: {
    resources: [{ value: { id: "widgets", contract: { kind: "file" } } }],
    endpoints: [{ value: endpoint }],
  },
};
const domain = [["domain", "widgets"]];
const service = [["endpoint", endpoint.id]];
const models = [
  ...service,
  ["schema", JSON.stringify(["widgets", "root", "/definitions/Widget"])],
];
const original = {
  "src/generated/index.ts": { kind: "barrel", owners: domain },
  "src/generated/widgets/index.ts": { kind: "barrel", owners: domain },
  "src/generated/widgets/types.ts": { kind: "types", owners: models },
};
const runtime = {
  ...original,
  "src/generated/widgets/schemas.ts": { kind: "schemas", owners: models },
  "src/generated/widgets/service.ts": { kind: "service", owners: service },
};

function pins(bytes: string, expected: typeof original | typeof runtime) {
  const { data, resources, artifacts } = parseLock(bytes, selection, true);
  requireEvidence(
    canonical(data.toolchain) ===
      canonical({
        frontspan: "0.0.0",
        parser: "1.5.0",
        emitter: "0.0.0",
        formatter: "0.0.0",
      }),
  );
  const resource = map(row(resources, "widgets").widgets);
  row(artifacts, ...Object.keys(expected));
  const digests = new Map<string, string>();
  for (const [path, { kind, owners }] of Object.entries(expected)) {
    const pin = map(artifacts[path]);
    requireEvidence(
      pin.kind === kind && canonical(pin.owners) === canonical(owners),
    );
    digests.set(path, text(pin.digest, sha));
  }
  return { resource, digests };
}

function operation(
  path: string,
  beforeDigest: string | null,
  afterDigest: string,
) {
  const action =
    beforeDigest === null
      ? "create"
      : beforeDigest === afterDigest
        ? "unchanged"
        : "update";
  return Object.freeze({ path, action, beforeDigest, afterDigest });
}

export function planOperations(
  baseline: string,
  candidate: string,
  artifacts: Readonly<Record<string, string>>,
) {
  const before = pins(baseline, original);
  const after = pins(candidate, runtime);
  requireEvidence(
    before.resource.rawDigest === after.resource.rawDigest &&
      before.resource.sourceDigest === after.resource.sourceDigest,
  );
  const output = snapshotArtifacts(artifacts);
  requireEvidence(output.size === after.digests.size);
  const paths = new Set([...before.digests.keys(), ...after.digests.keys()]);
  const operations = [...paths].sort().map((path) => {
    const bytes = output.get(path);
    const digest = after.digests.get(path);
    requireEvidence(
      digest &&
        bytes &&
        bytes.endsWith("\n") &&
        !bytes.startsWith("\uFEFF") &&
        !/[\r\0]/u.test(bytes) &&
        hash(bytes) === digest,
    );
    const prior = before.digests.get(path) ?? null;
    if (path.endsWith("/types.ts")) requireEvidence(prior === digest);
    return operation(path, prior, digest);
  });
  operations.push(operation(lock, hash(baseline), hash(candidate)));
  return Object.freeze(operations);
}

// External custody and claims are invisible to the in-tree mutex. Require an
// explicit fresh observation from private composition on both sides of the scan.
export async function preflightRuntimeTransition(
  root: string,
  baseline: string,
  candidate: string,
  artifacts: Readonly<Record<string, string>>,
  observeCustody: (
    projectBinding: string,
  ) => Promise<"clear" | "busy" | "unknown">,
) {
  try {
    const operations = planOperations(baseline, candidate, artifacts);
    const start = await observeTransitionWriter(root);
    const { projectBinding } = start;
    if ((await observeCustody(projectBinding)) !== "clear")
      return { ok: false, code: "TX_BUSY" } as const;
    const first = await observeTransitionTargets(
      root,
      projectBinding,
      operations,
    );
    if ((await observeCustody(projectBinding)) !== "clear")
      return { ok: false, code: "TX_BUSY" } as const;
    const last = await observeTransitionTargets(
      root,
      projectBinding,
      operations,
    );
    const end = await observeTransitionWriter(root);
    if (
      end.projectBinding !== projectBinding ||
      end.stateDigest !== start.stateDigest ||
      canonical(first) !== canonical(last)
    )
      return { ok: false, code: "TX_CONFLICT" } as const;
    const writerStateDigest = hash(
      canonical({ projectBinding, ...first, foreignWriterState: "clear" }),
    );
    return Object.freeze({
      ok: true as const,
      projectBinding,
      operations,
      parentBindings: Object.freeze(first.parentBindings),
      writerStateDigest,
    });
  } catch (error) {
    return refusal(error);
  }
}
