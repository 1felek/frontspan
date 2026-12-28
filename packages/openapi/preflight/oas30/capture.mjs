import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { extname, isAbsolute, join, resolve, sep } from "node:path";
import { isDeepStrictEqual, TextDecoder } from "node:util";
import { loadConfig, loadEffectiveConfig } from "@frontspan/core/config";
import { parseStrictJson } from "@frontspan/core/strict-json";
import { decodeOriginal } from "./decode.mjs";
import { validForms } from "./forms.mjs";
import { preflightValidator } from "./validator.mjs";

export { parseStrictJson };

const messages = {
  OAS_RAW_PIN_REQUIRED: "A valid raw input pin is required.",
  OAS_RAW_PIN_MISMATCH: "The captured input does not match the raw pin.",
  OAS_RESOURCE_INVALID: "Invalid offline configuration or policy evidence.",
  REF_FORBIDDEN: "Original document location is not permitted.",
  REF_UNRESOLVED: "Original document could not be captured.",
  REF_DOCUMENT_FORMAT: "Unsupported original document format.",
  REF_LIMIT: "Original document exceeds the byte limit.",
  OAS_UNSUPPORTED_DIALECT: "Unsupported original OpenAPI version.",
  OAS_ORIGINAL_INVALID: "Invalid original OpenAPI document.",
  OAS_VALIDATOR_UNAVAILABLE: "The validator sandbox is unavailable.",
  OAS_VALIDATOR_WORKER: "The validator worker failed.",
  OAS_VALIDATOR_TIMEOUT: "The validator timed out.",
  OAS_VALIDATOR_OUTPUT: "The validator exceeded its output limit.",
  OAS_VALIDATOR_IPC: "The validator protocol failed.",
};

function failure(code, phase = "load") {
  const diagnostic = Object.freeze({
    code,
    phase,
    severity: "error",
    message: messages[code],
  });
  return Object.freeze({ ok: false, diagnostics: Object.freeze([diagnostic]) });
}

function requireLocation(condition) {
  if (!condition) throw new Error("Invalid location.");
}

// Trusted local directories must remain stable. Reject aliases at every
// component, including the project root; this is not a hostile race sandbox.
function directories(path) {
  requireLocation(
    isAbsolute(path) &&
      resolve(path) === path &&
      path !== sep &&
      path.isWellFormed(),
  );
  let current = sep;
  const identities = [];
  for (const part of path.slice(1).split(sep)) {
    current = join(current, part);
    const stat = lstatSync(current, { bigint: true });
    requireLocation(stat.isDirectory());
    identities.push(`${stat.dev}:${stat.ino}`);
  }
  requireLocation(realpathSync.native(path) === path);
  return identities.join("/");
}

function sameFile(a, b) {
  return (
    b.isFile() &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function capture(file, before) {
  if (before.size > 1048576n) return failure("REF_LIMIT");
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
  requireLocation(
    typeof O_NOFOLLOW === "number" && typeof O_NONBLOCK === "number",
  );
  const fd = openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    requireLocation(sameFile(before, fstatSync(fd, { bigint: true })));
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) return failure("REF_UNRESOLVED");
      offset += count;
    }
    requireLocation(
      sameFile(before, fstatSync(fd, { bigint: true })) &&
        sameFile(before, lstatSync(file, { bigint: true })),
    );
    return { ok: true, bytes };
  } finally {
    closeSync(fd);
  }
}

// Core discovers custom directories from the root document. Only project its
// paths here; Core still owns all document loading, validation and policy.
function separateInputs(projectRoot, rootFile, grant, evidence) {
  const inputs = new Map();
  function inspect(path, directory = false, optional = false) {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat && optional) {
      inputs.set(path, undefined);
      return;
    }
    requireLocation(directory ? stat.isDirectory() : stat.isFile());
    requireLocation(stat.dev !== grant.dev || stat.ino !== grant.ino);
    inputs.set(path, stat);
    return stat;
  }
  function directory(relative, optional = false) {
    requireLocation(
      typeof relative === "string" &&
        relative.length <= 1024 &&
        relative.isWellFormed(),
    );
    let path = projectRoot;
    for (const part of relative.split("/")) {
      requireLocation(part && part !== "." && part !== "..");
      path = join(path, part);
      if (!inspect(path, true, optional)) return;
    }
    requireLocation(realpathSync.native(path) === path);
    return path;
  }
  const file = join(projectRoot, "frontspan.config.json");
  const config = inspect(file);
  for (const entry of evidence) {
    const path = directory(
      Object.getOwnPropertyDescriptor(entry, "packageDirectory")?.value,
    );
    requireLocation(!rootFile.startsWith(path + sep));
    inspect(join(path, "package.json"));
    inspect(join(path, "frontspan-preset.json"));
  }
  requireLocation(config.size <= 256n * 1024n);
  const raw = capture(file, config);
  requireLocation(raw.ok);
  const { paths } = parseStrictJson(
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      raw.bytes,
    ),
  );

  // Match Core's aggregate listing bound and endpoint depth. Stat only: no
  // document contents, symlink traversal or unbounded directory snapshots.
  let remaining = 1024;
  function scan(path, domains) {
    if (!path) return;
    const dir = opendirSync(path);
    try {
      for (let entry; (entry = dir.readSync());) {
        requireLocation(remaining-- > 0);
        const child = join(path, entry.name);
        inspect(child, domains);
        if (domains) scan(child, false);
      }
    } finally {
      dir.closeSync();
    }
  }
  for (const kind of ["resources", "endpoints", "environments"]) {
    scan(
      directory(paths?.[kind] ?? `frontspan/${kind}`, true),
      kind === "endpoints",
    );
  }

  // The public loaders reopen paths. Refuse substitutions across each await,
  // including a newly populated optional directory or a same-byte replacement.
  return () => {
    requireLocation(sameFile(grant, lstatSync(rootFile, { bigint: true })));
    for (const [path, before] of inputs) {
      const now = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (!before) requireLocation(!now);
      else if (before.isDirectory())
        requireLocation(
          now.isDirectory() &&
            before.dev === now.dev &&
            before.ino === now.ino &&
            before.ctimeNs === now.ctimeNs,
        );
      else requireLocation(sameFile(before, now));
    }
  };
}

function offline(config) {
  const resource = config.resources[0]?.value;
  return (
    config.resources.length === 1 &&
    resource.kind === "http" &&
    resource.contract.kind === "file" &&
    !resource.upstream &&
    config.endpoints.length > 0 &&
    config.endpoints.every(
      ({ value }) =>
        value.resourceId === resource.id &&
        value.execution.mode === "types-only" &&
        value.query?.kind === "none" &&
        value.response.kind === "data" &&
        value.response.mapping === undefined,
    )
  );
}

// The caller independently supplies a canonical absolute file grant and pin,
// not a locator derived from the authored configuration or the contract.
export function captureOriginal(request) {
  return captureWithForms(request);
}

export async function captureWithForms(request, collect) {
  let prepare;
  try {
    // Even Core's authored loader inspects contract path metadata.
    prepare = preflightValidator();
    if (typeof prepare !== "function") throw new Error();
  } catch {
    return failure("OAS_VALIDATOR_UNAVAILABLE", "parse");
  }

  let fallback = "OAS_RESOURCE_INVALID";
  try {
    const {
      projectRoot,
      rootFile,
      expectedRawDigest,
      evidence: supplied,
      profile,
      environmentProfile,
    } = request;
    if (
      typeof expectedRawDigest !== "string" ||
      !/^sha256:[0-9a-f]{64}$/u.test(expectedRawDigest)
    )
      return failure("OAS_RAW_PIN_REQUIRED");
    if (!Array.isArray(supplied) || supplied.length > 512)
      return failure(fallback);
    // Preserve Core's own-data-property checks while pinning all records before IO.
    const evidence = [];
    for (let i = 0; i < supplied.length; i++) {
      const record = Object.getOwnPropertyDescriptor(supplied, i)?.value;
      if (!record || typeof record !== "object") return failure(fallback);
      evidence.push(
        Object.create(null, Object.getOwnPropertyDescriptors(record)),
      );
    }
    fallback = "REF_FORBIDDEN";
    const root = directories(projectRoot);
    if (
      typeof rootFile !== "string" ||
      !rootFile.startsWith(projectRoot + sep) ||
      resolve(rootFile) !== rootFile
    )
      return failure(fallback);
    const parent = resolve(rootFile, "..");
    const dirs = directories(parent);
    fallback = "OAS_RESOURCE_INVALID";
    const grant = lstatSync(rootFile, { bigint: true, throwIfNoEntry: false });
    if (!grant) return failure("REF_FORBIDDEN");
    requireLocation(
      grant.isFile() && realpathSync.native(rootFile) === rootFile,
    );
    let validate;
    try {
      validate = prepare(grant);
      if (typeof validate !== "function") throw new Error();
    } catch {
      return failure("OAS_VALIDATOR_UNAVAILABLE", "parse");
    }
    const checkMetadata = separateInputs(
      projectRoot,
      rootFile,
      grant,
      evidence,
    );
    function checkInputs() {
      requireLocation(
        root === directories(projectRoot) && dirs === directories(parent),
      );
      checkMetadata();
    }
    checkInputs();
    const authored = await loadConfig(projectRoot);
    checkInputs();
    if (!authored.ok || !offline(authored.config)) return failure(fallback);
    const resource = authored.config.resources[0].value;
    if (join(projectRoot, resource.contract.path) !== rootFile)
      return failure("REF_FORBIDDEN");
    const effective = await loadEffectiveConfig(projectRoot, {
      evidence,
      profile,
      environmentProfile,
    });
    checkInputs();
    if (
      !effective.ok ||
      effective.config.resources.length !== 1 ||
      effective.config.resources[0].id !== resource.id ||
      effective.config.endpoints.length !== authored.config.endpoints.length ||
      !effective.config.endpoints.every(
        (endpoint, i) =>
          endpoint.executionMode === "types-only" &&
          endpoint.id === authored.config.endpoints[i].value.id &&
          endpoint.resourceId === resource.id,
      )
    )
      return failure(fallback);

    // The public effective loader owns a separate authored read. Reject drift
    // in fields not exposed by effective policy (notably source method/path).
    const current = await loadConfig(projectRoot);
    checkInputs();
    if (!current.ok || !isDeepStrictEqual(current.config, authored.config))
      return failure(fallback);

    const ext = extname(rootFile);
    if (![".json", ".yaml", ".yml"].includes(ext))
      return failure("REF_DOCUMENT_FORMAT");
    const format = ext === ".json" ? "json" : "yaml";
    fallback = "REF_UNRESOLVED";
    const raw = capture(rootFile, grant);
    if (!raw.ok) return raw;
    checkInputs();
    const { bytes } = raw;
    const rawDigest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    if (rawDigest !== expectedRawDigest) return failure("OAS_RAW_PIN_MISMATCH");

    let json;
    try {
      json = decodeOriginal(bytes, format);
      if (validForms(json, collect) !== true)
        return failure("OAS_ORIGINAL_INVALID", "parse");
    } catch (error) {
      return failure(
        error?.code === "OAS_UNSUPPORTED_DIALECT"
          ? error.code
          : "OAS_ORIGINAL_INVALID",
        "parse",
      );
    }
    try {
      if (validate({ bytes, format }) !== true)
        return failure("OAS_ORIGINAL_INVALID", "parse");
    } catch (error) {
      const code = error?.code;
      return failure(
        typeof code === "string" &&
          code.startsWith("OAS_VALIDATOR_") &&
          Object.hasOwn(messages, code)
          ? code
          : "OAS_VALIDATOR_WORKER",
        "parse",
      );
    }
    // Selection uses only the mapped endpoint fields. Private provisioning
    // fingerprints the same validated inputs without reopening configuration.
    collect?.configured?.(
      authored.config.endpoints.map(({ value }, i) => {
        const {
          id,
          domain,
          name,
          resourceId,
          source,
          execution,
          query,
          response,
        } = value;
        return {
          id,
          domain,
          name,
          resourceId,
          source,
          execution,
          query,
          response,
          policyRef: effective.config.endpoints[i].id,
        };
      }),
      authored.config.paths.generated,
      authored.config,
      effective.config,
      { evidence, profile, environmentProfile },
    );
    const value = Object.freeze({
      resourceId: resource.id,
      rootDocumentId: "root",
      dialect: json.openapi,
      rawDigest,
      json,
    });
    return Object.freeze({ ok: true, value, diagnostics: Object.freeze([]) });
  } catch {
    return failure(fallback);
  }
}
