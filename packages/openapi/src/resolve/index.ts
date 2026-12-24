import type { Diagnostic } from "@frontspan/core";
import type {
  Dialect,
  Json,
  ResolvedDocument,
  ResolvedInput,
  Result,
} from "../internal/contracts.js";
import { decodeDocument, DecodeError } from "./decode.mjs";
import { createLocalReader, rootDocumentId } from "./local-files.mjs";
import { ResolutionError, resolveGraph } from "./references.js";
import {
  createSwaggerValidator,
  SwaggerValidationError,
} from "./swagger-validator.mjs";

export const ceilings = Object.freeze({
  documentBytes: 1024 ** 2,
  totalBytes: 8 * 1024 ** 2,
  documents: 32,
  depth: 64,
  nodes: 100_000,
  refs: 10_000,
  nonSchemaHops: 64,
  diagnostics: 256,
});

type Limits = { readonly [K in keyof typeof ceilings]: number };

type LocalRequest = Readonly<{
  resourceId: string;
  rootFile: string;
  allowedRoots: readonly { readonly id: string; readonly directory: string }[];
  limits?: Partial<Limits>;
}>;

type Raw = ReturnType<ReturnType<typeof createLocalReader>["readRoot"]>;

// Trusted stage seam for tests and the dedicated production adapter below.
type OriginalValidator = (
  input: Readonly<{ document: Json; dialect: Dialect; raw: Raw }>,
) => boolean;

export function importSwaggerOffline(
  request: LocalRequest,
): Result<ResolvedInput> {
  return importOriginalSwagger(request);
}

// The caller authenticates the locator and pin; the producer supplies neither.
export function importPinnedSwaggerOffline(
  request: Pick<LocalRequest, "resourceId" | "rootFile">,
  expectedRawDigest: string,
): Result<ResolvedInput> {
  if (
    typeof expectedRawDigest !== "string" ||
    !/^sha256:[0-9a-f]{64}$/u.test(expectedRawDigest)
  ) {
    return failure(
      "OAS_RAW_PIN_REQUIRED",
      "load",
      "A valid raw input pin is required.",
    );
  }
  const { resourceId, rootFile } = request;
  return importOriginalSwagger(
    { resourceId, rootFile, allowedRoots: [], limits: { documents: 1 } },
    expectedRawDigest,
  );
}

function importOriginalSwagger(
  request: LocalRequest,
  expectedRawDigest?: string,
): Result<ResolvedInput> {
  try {
    const validate = createSwaggerValidator();
    return resolve(
      request,
      ({ raw }) => validate(raw),
      true,
      expectedRawDigest,
    );
  } catch (error) {
    if (error instanceof SwaggerValidationError)
      return failure(error.code, "parse", error.message);
    return failure(
      "OAS_VALIDATOR_UNAVAILABLE",
      "parse",
      "The Swagger validator sandbox is unavailable.",
    );
  }
}

function failure(
  code: string,
  phase: Diagnostic["phase"],
  message: string,
): Result<never> {
  return {
    ok: false,
    diagnostics: [{ code, phase, message, severity: "error" }],
  };
}

type JsonObject = { readonly [key: string]: Json };

function object(value: Json): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rootDialect(document: Json): Dialect | undefined {
  if (!object(document)) return undefined;
  const swagger = Object.hasOwn(document, "swagger");
  const openapi = Object.hasOwn(document, "openapi");
  if (swagger === openapi) return undefined;
  if (swagger) return document.swagger === "2.0" ? "2.0" : undefined;
  const version = document.openapi;
  return typeof version === "string" &&
    /^3\.[01]\.(?:0|[1-9][0-9]*)$/u.test(version)
    ? (version as Dialect)
    : undefined;
}

function freezeDocument(value: Json): void {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeDocument(child);
    Object.freeze(value);
  }
}

export function resolveOffline(
  request: LocalRequest,
  validateOriginal: OriginalValidator | undefined,
  swaggerOnly = false,
): Result<ResolvedInput> {
  return resolve(request, validateOriginal, swaggerOnly);
}

function resolve(
  request: LocalRequest,
  validateOriginal: OriginalValidator | undefined,
  swaggerOnly: boolean,
  expectedRawDigest?: string,
): Result<ResolvedInput> {
  if (typeof validateOriginal !== "function") {
    return failure(
      "OAS_ORIGINAL_VALIDATION_REQUIRED",
      "parse",
      "An original-version structural validator must be supplied by the trusted caller.",
    );
  }
  if (!/^[a-z][a-z0-9-]{0,62}$/u.test(request.resourceId)) {
    return failure(
      "OAS_RESOURCE_INVALID",
      "load",
      "Resource identity is invalid.",
    );
  }
  const limits: Limits = { ...ceilings, ...request.limits };
  for (const key of Object.keys(ceilings) as (keyof Limits)[]) {
    if (
      !Number.isSafeInteger(limits[key]) ||
      limits[key] < 1 ||
      limits[key] > ceilings[key]
    ) {
      return failure(
        "OAS_LIMIT_INVALID",
        "load",
        "Import limits may only lower the approved ceilings.",
      );
    }
  }

  let phase: Diagnostic["phase"] = "load";
  let workerFailure: SwaggerValidationError | undefined;
  try {
    const reader = createLocalReader(
      request.rootFile,
      request.allowedRoots,
      limits,
    );
    let remainingNodes = limits.nodes;

    function decode(raw: Raw): ResolvedDocument {
      const { json, nodes } = decodeDocument(raw.bytes, raw.format, {
        ...limits,
        nodes: remainingNodes,
      });
      remainingNodes -= nodes;
      freezeDocument(json);
      return { json, rawDigest: raw.rawDigest };
    }
    const rawRoot = reader.readRoot();
    if (
      expectedRawDigest !== undefined &&
      rawRoot.rawDigest !== expectedRawDigest
    ) {
      return failure(
        "OAS_RAW_PIN_MISMATCH",
        "load",
        "The captured input does not match the raw pin.",
      );
    }
    phase = "parse";
    const root = decode(rawRoot);
    if (swaggerOnly && rootDialect(root.json) !== "2.0") {
      return failure(
        "OAS_UNSUPPORTED_DIALECT",
        "parse",
        "Only original Swagger 2.0 documents are supported for import.",
      );
    }
    const dialect = rootDialect(root.json);
    if (!dialect) {
      return failure(
        "OAS_UNSUPPORTED_VERSION",
        "parse",
        "Document does not declare a supported original OpenAPI version.",
      );
    }
    if (
      validateOriginal({ document: root.json, dialect, raw: rawRoot }) !== true
    ) {
      return failure(
        "OAS_ORIGINAL_INVALID",
        "parse",
        "Original-version OpenAPI validation failed.",
      );
    }

    phase = "resolve";
    const decoded = new Map([[rootDocumentId as string, root]]);
    const value = resolveGraph(
      { resourceId: request.resourceId, dialect, rootDocumentId, root, limits },
      (from, path) => {
        // The reader checks the grant before any reference-selected metadata or content access.
        const { documentId, raw } = reader.readReference(from, path);
        const cached = decoded.get(documentId);
        if (cached) return { documentId, document: cached };
        let document: ResolvedDocument;
        try {
          document = decode(raw);
        } catch (error) {
          if (
            error instanceof DecodeError &&
            (error.code === "NODES" || error.code === "DEPTH")
          ) {
            throw new ResolutionError("REF_LIMIT");
          }
          throw new ResolutionError("REF_DOCUMENT_PARSE");
        }
        // Standalone target fragments are typed by the resolver. A full referenced
        // OpenAPI document also needs its own original-version structural validation.
        if (
          object(document.json) &&
          (Object.hasOwn(document.json, "openapi") ||
            Object.hasOwn(document.json, "swagger"))
        ) {
          if (swaggerOnly && rootDialect(document.json) !== "2.0") {
            throw new ResolutionError("OAS_UNSUPPORTED_DIALECT");
          }
          try {
            if (
              rootDialect(document.json) !== dialect ||
              validateOriginal({ document: document.json, dialect, raw }) !==
                true
            ) {
              throw new ResolutionError("REF_DOCUMENT_VALIDATION");
            }
          } catch (error) {
            if (error instanceof SwaggerValidationError) workerFailure = error;
            throw new ResolutionError("REF_DOCUMENT_VALIDATION");
          }
        }
        decoded.set(documentId, document);
        return { documentId, document };
      },
    );
    return { ok: true, value, diagnostics: [] };
  } catch (error) {
    if (workerFailure)
      return failure(workerFailure.code, phase, workerFailure.message);
    if (error instanceof DecodeError)
      return failure(`OAS_${error.code}`, "parse", error.message);
    if (
      error instanceof ResolutionError ||
      error instanceof SwaggerValidationError
    )
      return failure(error.code, phase, error.message);
    return failure(
      "OAS_IMPORT_FAILED",
      phase,
      "Offline OpenAPI import failed.",
    );
  }
}
