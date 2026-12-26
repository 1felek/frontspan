import type { EndpointConfig } from "@frontspan/core";
import { inspectRevision } from "@frontspan/core/config-writer";
import { parseStrictJson } from "@frontspan/core/strict-json";
import { canonicalJson } from "../src/plan/canonical.js";
import { matchesAuthoredEndpoint } from "../src/sync/authored-selection.js";
import { snapshotPath } from "../src/sync/baseline-lock.js";
import { projectFirstGenerationSnapshot } from "../src/sync/first-generation.js";
import { openSyncObservation } from "../src/sync/local-observation.mjs";
import { replayRuntimeBaseline } from "./runtime-replay.js";
import { snapshotUtf8 } from "../src/sync/snapshot-bytes.mjs";
import { verifySnapshot } from "../src/sync/snapshot.js";

type ReplayInputs = Parameters<typeof replayRuntimeBaseline>;
type Projection = Parameters<typeof projectFirstGenerationSnapshot>[0];
// Bound by the private embedding to OpenAPI's selectRuntimeSwagger, never
// selected by authored config. No cross-package internal import or fallback.
type SelectRuntimeSwagger = (
  rootFile: string,
  rawDigest: string,
  endpoint: EndpointConfig,
) =>
  | (Omit<Projection, "basePath"> & {
      readonly originalBasePath: "/";
      readonly rawDigest: string;
    })
  | undefined;

/** A staged snapshot is evidence to compare, never a substitute for import.
 * This returns verified data only, not permission to render or dispatch. */
export async function verifyRuntimeCandidate(
  original: ReplayInputs[0],
  staged: ReplayInputs[1],
  accepted: ReplayInputs[2],
  snapshotDigest: string,
  selectRuntimeSwagger: SelectRuntimeSwagger,
) {
  try {
    if (typeof snapshotDigest !== "string") return;
    const path = snapshotPath("widgets", snapshotDigest);
    if (!path) return;
    const root = staged.root;
    const replay = await replayRuntimeBaseline(
      original,
      { ...staged, root },
      accepted,
    );
    if (!replay) return;
    const { candidate, rawPath, rawDigest, sourceDigest } = replay;
    const reader = await openSyncObservation(root);
    const imported = selectRuntimeSwagger(
      `${reader.root}/${rawPath}`,
      rawDigest,
      candidate.endpoint,
    );
    if (
      !imported ||
      imported.resourceId !== "widgets" ||
      imported.rawDigest !== rawDigest ||
      imported.originalBasePath !== "/"
    )
      return;
    // The accepted file is fixed to JSON. Cross-check the detached original,
    // not a defaulted projection or a second parse of a mutable path.
    const raw = replay.readRaw();
    const document = parseStrictJson(snapshotUtf8(raw));
    if (
      !document ||
      typeof document !== "object" ||
      !("swagger" in document) ||
      document.swagger !== "2.0" ||
      !("basePath" in document) ||
      !Object.hasOwn(document, "basePath") ||
      document.basePath !== "/"
    )
      return;
    const projected = projectFirstGenerationSnapshot({
      ...imported,
      basePath: imported.originalBasePath,
    });
    if (!projected.ok) return;
    const importedIR = canonicalJson(imported.selectedIR);
    const observed = await reader.observe(path);
    if (
      observed.kind !== "file" ||
      observed.bytes.length !== projected.value.length ||
      !observed.bytes.every((byte, index) => byte === projected.value[index])
    )
      return;
    const verified = verifySnapshot("widgets", observed.bytes, {
      sourceVersion: "2.0",
      rawDigest,
      sourceDigest,
      snapshotDigest,
    });
    if (!verified.ok) return;
    const { selectedIR, endpointPins } = verified.value;
    const endpoint = selectedIR.endpoints["widgets.read"];
    // Authored matching permits equivalent defaults. R3 allows only the
    // execution change, including for optional exposed fields.
    if (
      !matchesAuthoredEndpoint(endpoint, candidate.endpoint) ||
      canonicalJson(endpoint) !==
        canonicalJson({
          ...replay.baseline.endpoint,
          execution: candidate.endpoint.execution,
        }) ||
      canonicalJson(selectedIR) !== importedIR
    )
      return;
    const live = await reader.observe(rawPath);
    if (
      live.kind !== "file" ||
      live.bytes.length !== raw.length ||
      !raw.every((byte, index) => byte === live.bytes[index])
    )
      return;
    const revision = await inspectRevision(reader.root, { evidence: [] });
    await reader.sameProject();
    if (!revision.ok || revision.revision !== candidate.stagedRevision) return;
    return Object.freeze({
      ...replay,
      candidate: Object.freeze({
        ...candidate,
        snapshotDigest,
        exposedDigest: endpointPins["widgets.read"].exposedDigest,
        selectedIR,
      }),
    });
  } catch {
    return undefined;
  }
}
