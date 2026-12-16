import type { ContractIR, EndpointConfig } from "@frontspan/core";
import type { Outcome } from "../internal/contracts.js";
import { compare, portablePath, Problems } from "../internal/validation.js";
import { canonicalJson } from "../plan/canonical.js";
import { matchesAuthoredEndpoint } from "./authored-selection.js";
import {
  artifactPin,
  snapshotPath,
  type BaselineLock,
} from "./baseline-lock.js";
import {
  generationInputDigest,
  regeneratePinned,
  renderTypes,
  type ReplaySettings,
} from "./regenerate.js";
import { byteDigest, snapshotUtf8, utf8Bytes } from "./snapshot-bytes.mjs";
import { maxSnapshotBytes, verifySnapshot } from "./snapshot.js";

type ReadonlyData<T> = { readonly [K in keyof T]: ReadonlyData<T[K]> };
type SwaggerSelection = Readonly<{
  resourceId: string;
  basePath: string;
  catalog: ReadonlyData<Pick<ContractIR, "sources" | "schemas">>;
  operationFindings: readonly Readonly<{ operationId: string }>[];
  selectedIR: ContractIR;
}>;

type FirstGenerationInput = SwaggerSelection &
  Readonly<{
    endpoint: EndpointConfig;
    contractPath: string;
    rawDigest: string;
    snapshotDigest: string;
    snapshotBytes: Uint8Array | undefined;
    settings: Omit<ReplaySettings, "profile"> & {
      readonly profile: { readonly mode: "types" };
    };
  }>;

const isDigest = (value: unknown): value is string =>
  typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value);

const errors = {
  FIRST_SELECTION_MISMATCH:
    "The selected Swagger IR does not match the authorized inputs.",
  FIRST_SNAPSHOT_MISSING: "The authorized snapshot capture is missing.",
  FIRST_SNAPSHOT_MISMATCH:
    "The canonical snapshot does not match the authorized import.",
  FIRST_GENERATION_INVALID:
    "The authorized inputs do not replay as a types-only baseline.",
} as const;

function failed(code: keyof typeof errors): Outcome<never> {
  const problems = new Problems();
  problems.report(code, errors[code]);
  return problems.failure();
}

function snapshotProjection({
  resourceId,
  basePath,
  catalog,
  operationFindings,
  selectedIR,
}: SwaggerSelection) {
  const source = Object.hasOwn(catalog.sources, resourceId)
    ? catalog.sources[resourceId]
    : undefined;
  if (
    !source ||
    source.kind !== "openapi" ||
    source.version !== "2.0" ||
    Object.keys(catalog.sources).length !== 1 ||
    selectedIR.irVersion !== 1 ||
    Object.keys(selectedIR.endpoints).length !== 1 ||
    Object.values(source.operations).some(
      (op) =>
        op.origin.documentId !== "root" ||
        op.parameters.some(
          (parameter) => parameter.origin.documentId !== "root",
        ),
    ) ||
    Object.values(catalog.schemas).some(
      ({ origin }) => origin.documentId !== "root",
    )
  )
    return;
  return (
    canonicalJson({
      snapshotVersion: 1,
      irVersion: 1,
      basePath,
      source,
      blockedOperations: [
        ...new Set(operationFindings.map(({ operationId }) => operationId)),
      ].sort(compare),
      schemas: catalog.schemas,
      endpoints: selectedIR.endpoints,
    }) + "\n"
  );
}

/** In-memory fixture projection only. It never supplies authority or replaces a captured snapshot. */
export function projectFirstGenerationSnapshot(
  input: SwaggerSelection,
): Outcome<Uint8Array> {
  try {
    const text = snapshotProjection(input);
    if (text === undefined) return failed("FIRST_SELECTION_MISMATCH");
    const bytes = utf8Bytes(text);
    const verified = verifySnapshot(input.resourceId, bytes);
    if (!verified.ok) return verified;
    if (
      canonicalJson(verified.value.selectedIR) !==
      canonicalJson(input.selectedIR)
    )
      return failed("FIRST_SELECTION_MISMATCH");
    return { ok: true, value: bytes, diagnostics: [] };
  } catch {
    return failed("FIRST_SELECTION_MISMATCH");
  }
}

/** Portable proposal only. The embedding independently admits and observes the checkout and inputs. */
export function prepareFirstGeneration(input: FirstGenerationInput) {
  try {
    const {
      resourceId,
      endpoint,
      selectedIR,
      contractPath,
      rawDigest,
      snapshotDigest,
      snapshotBytes,
      settings,
    } = input;
    const fixedSnapshotPath = snapshotPath(resourceId, snapshotDigest);
    if (
      fixedSnapshotPath === undefined ||
      !isDigest(rawDigest) ||
      !portablePath(contractPath) ||
      endpoint.resourceId !== resourceId ||
      !matchesAuthoredEndpoint(
        Object.hasOwn(selectedIR.endpoints, endpoint.id)
          ? selectedIR.endpoints[endpoint.id]
          : undefined,
        endpoint,
      )
    )
      return failed("FIRST_SELECTION_MISMATCH");
    if (settings.profile.mode !== "types")
      return failed("FIRST_GENERATION_INVALID");

    if (snapshotBytes === undefined) return failed("FIRST_SNAPSHOT_MISSING");
    if (snapshotBytes.byteLength > maxSnapshotBytes)
      return failed("FIRST_SNAPSHOT_MISMATCH");
    const captured = new Uint8Array(snapshotBytes);
    // Pin the exact captured bytes before decoding or using any snapshot data.
    if (byteDigest(captured) !== snapshotDigest)
      return failed("FIRST_SNAPSHOT_MISMATCH");
    const verified = verifySnapshot(resourceId, captured);
    if (!verified.ok) return verified;
    const { resourcePin, endpointPins } = verified.value;
    if (
      rawDigest !== resourcePin.rawDigest ||
      snapshotProjection(input) !== snapshotUtf8(captured)
    )
      return failed("FIRST_SNAPSHOT_MISMATCH");
    if (canonicalJson(verified.value.selectedIR) !== canonicalJson(selectedIR))
      return failed("FIRST_SELECTION_MISMATCH");

    const rendered = renderTypes({
      generatedRoot: settings.generatedRoot,
      ir: verified.value.selectedIR,
    });
    if (!rendered.ok) return failed("FIRST_GENERATION_INVALID");
    const { artifacts, plan } = rendered.value;
    const lock: BaselineLock = {
      lockVersion: 1,
      irVersion: 1,
      configSchemaVersion: 1,
      toolchain: settings.toolchain,
      policyDigest: settings.policyDigest,
      generationInputDigest: generationInputDigest(settings, plan),
      resources: { [resourceId]: resourcePin },
      endpoints: endpointPins,
      artifacts: Object.fromEntries(
        artifacts.map((artifact) => [artifact.path, artifactPin(artifact)]),
      ),
    };
    const lockText = `${canonicalJson(lock)}\n`;
    const replay = regeneratePinned(
      utf8Bytes(lockText),
      new Map([[resourceId, captured]]),
      settings,
    );
    if (
      !replay.ok ||
      replay.value.lockText !== lockText ||
      canonicalJson(replay.value.artifacts) !== canonicalJson(artifacts)
    )
      return failed("FIRST_GENERATION_INVALID");

    return {
      ok: true as const,
      value: { lockText, lockDigest: replay.value.lockDigest, artifacts },
      diagnostics: [],
    };
  } catch {
    return failed("FIRST_GENERATION_INVALID");
  }
}
