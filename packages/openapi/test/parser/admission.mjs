import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, openSync, readSync } from "node:fs";
import { TextDecoder } from "node:util";

export const limits = Object.freeze({
  documentBytes: 1024 ** 2,
  totalBytes: 8 * 1024 ** 2,
  documents: 32,
  depth: 64,
  nodes: 100_000,
  refs: 10_000,
  nonSchemaHops: 64,
  diagnostics: 256,
});
export const baseDialect = "https://spec.openapis.org/oas/3.1/dialect/base";
export const methods = new Set([
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
  "query",
]);
export const isRecord = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export const digest = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");
export const canonical = (value) =>
  JSON.stringify(value, (_key, item) =>
    isRecord(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
const escapeToken = (key) => key.replaceAll("~", "~0").replaceAll("/", "~1");
const forbiddenKeys = new Set(["__proto__", "constructor", "prototype"]);
export const isForbiddenKey = (key) => forbiddenKeys.has(key);

export class Rejection extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
function reject(code) {
  throw new Rejection(code);
}

// Only the caller opens known synthetic fixture names. No reference value can reach this function.
export function readFixture(path) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) reject("NOT_REGULAR_FILE");
    if (stat.size > limits.documentBytes) reject("DOCUMENT_BYTES");
    const bytes = Buffer.allocUnsafe(limits.documentBytes + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = readSync(fd, bytes, used, bytes.length - used, null);
      if (count === 0) break;
      used += count;
    }
    if (used > limits.documentBytes) reject("DOCUMENT_BYTES");
    return bytes.subarray(0, used);
  } finally {
    closeSync(fd);
  }
}

export class Budget {
  documents = 0;
  totalBytes = 0;
  nodes = 0;
  refs = 0;

  admit(bytes) {
    if (bytes.length > limits.documentBytes) reject("DOCUMENT_BYTES");
    if (++this.documents > limits.documents) reject("DOCUMENTS");
    this.totalBytes += bytes.length;
    if (this.totalBytes > limits.totalBytes) reject("TOTAL_BYTES");
  }

  inspect(root) {
    const references = new Map();
    const dialects = [];
    const visit = (value, pointer, parents) => {
      if (++this.nodes > limits.nodes) reject("NODES");
      if (
        value === null ||
        typeof value === "string" ||
        typeof value === "boolean"
      )
        return;
      if (typeof value === "number" && Number.isFinite(value)) return;
      if (typeof value !== "object") reject("NON_JSON_VALUE");
      if (parents >= limits.depth) reject("DEPTH");
      if (isRecord(value)) {
        if (Object.hasOwn(value, "$ref")) {
          if (++this.refs > limits.refs) reject("REF_EDGES");
          references.set(pointer, value.$ref);
        }
        if (Object.hasOwn(value, "$schema")) dialects.push(value.$schema);
        if (
          ["$id", "$dynamicRef", "$recursiveRef"].some((key) =>
            Object.hasOwn(value, key),
          )
        ) {
          reject("UNSUPPORTED_REF_CONTEXT");
        }
      }
      for (const [key, child] of Object.entries(value)) {
        if (isForbiddenKey(key)) reject("FORBIDDEN_KEY");

        visit(child, `${pointer}/${escapeToken(key)}`, parents + 1);
      }
    };
    visit(root, "", 0);
    return { references, dialects };
  }
}

export const yamlOptions = {
  json: false,
  maxDepth: limits.depth,
  maxAliases: 0,
  maxTotalMergeKeys: 0,
};
// CORE_SCHEMA with realMapTag yields mappings as Maps, before any key coercion.
function convertYaml(root, remainingNodes) {
  const seen = new WeakSet();
  function convert(value, depth) {
    if (--remainingNodes < 0) reject("NODES");
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      Number.isFinite(value)
    )
      return value;
    const sequence = Array.isArray(value);
    if (!sequence && !(value instanceof Map)) reject("NON_JSON_VALUE");
    if (depth >= limits.depth) reject("DEPTH");
    if (seen.has(value)) reject("YAML_ALIAS");
    seen.add(value);
    if ((sequence ? value.length : value.size) > remainingNodes)
      reject("NODES");
    if (sequence) return value.map((item) => convert(item, depth + 1));

    const record = Object.create(null);
    for (const [key, item] of value) {
      if (typeof key !== "string") reject("YAML_NON_STRING_KEY");
      if (isForbiddenKey(key)) reject("FORBIDDEN_KEY");
      if (key === "<<") reject("YAML_MERGE_KEY");
      record[key] = convert(item, depth + 1);
    }
    return record;
  }
  return convert(root, 0);
}

export function decode(
  bytes,
  format,
  { yaml, parseJson, budget = new Budget() },
) {
  budget.admit(bytes);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    reject("UTF8");
  }
  const schema =
    format === "yaml" ? yaml.CORE_SCHEMA.withTags(yaml.realMapTag) : undefined;
  let value;
  try {
    value =
      format === "yaml"
        ? yaml.load(text, { ...yamlOptions, schema })
        : parseJson(text);
  } catch (error) {
    if (format === "json") {
      if (error.code === "CFG_DUPLICATE_KEY") reject("JSON_DUPLICATE_KEY");
      if (error.code === "CFG_FORBIDDEN_KEY") reject("FORBIDDEN_KEY");
      if (error.code === "CFG_LIMIT_EXCEEDED") reject("DEPTH");
      reject("JSON_PARSE");
    }
    if (error.reason?.includes("maxAliases")) reject("YAML_ALIAS");
    if (error.reason?.includes("maxDepth")) reject("DEPTH");
    if (error.reason?.includes("duplicated mapping key"))
      reject("YAML_DUPLICATE_KEY");
    reject("YAML_PARSE");
  }
  if (format === "yaml")
    value = convertYaml(value, limits.nodes - budget.nodes);
  return { value, ...budget.inspect(value) };
}

export function referenceGate(refs) {
  const direct = new Map();
  for (const [from, ref] of refs) {
    if (typeof ref !== "string" || !ref.startsWith("#"))
      reject("EXTERNAL_OR_INVALID_REF");
    let pointer;
    try {
      pointer = decodeURIComponent(ref.slice(1));
    } catch {
      reject("INVALID_REF_POINTER");
    }
    if (
      (pointer !== "" && !pointer.startsWith("/")) ||
      /~(?![01])/u.test(pointer)
    )
      reject("INVALID_REF_POINTER");
    direct.set(from, pointer);
  }
  // Conservative comparator admission: bound all consecutive direct $ref chains, regardless of
  // schema kind. Do not build/resolve a graph, load targets, or classify reference hops for #46.
  for (const from of direct.keys()) {
    let next = from;
    let hops = 0;
    while (direct.has(next)) {
      if (++hops > limits.nonSchemaHops) reject("DIRECT_REF_HOPS");
      next = direct.get(next);
    }
  }
}

export function policyGate({ value, dialects, references }) {
  if (!isRecord(value)) reject("NOT_DOCUMENT");
  const hasSwagger = Object.hasOwn(value, "swagger");
  const hasOpenapi = Object.hasOwn(value, "openapi");
  if (hasSwagger === hasOpenapi)
    reject(hasSwagger ? "CONFLICTING_VERSION" : "MISSING_VERSION");
  const version = hasSwagger ? value.swagger : value.openapi;
  if (
    hasSwagger
      ? version !== "2.0"
      : typeof version !== "string" || !/^3\.[01]\.\d+$/u.test(version)
  )
    reject("UNSUPPORTED_VERSION");
  if (Object.hasOwn(value, "jsonSchemaDialect"))
    dialects = [...dialects, value.jsonSchemaDialect];
  if (
    dialects.length > 0 &&
    (!version.startsWith("3.1.") || dialects.some((uri) => uri !== baseDialect))
  )
    reject("UNAPPROVED_DIALECT");
  if (typeof value.info?.version !== "string")
    reject("MISSING_OR_INVALID_INFO_VERSION");
  const operationIds = new Set();
  // Inspect direct Path Item locations only, not schemas, extension data, or ref targets.
  for (const [pathMap, pathKeysOnly] of [
    [value.paths, true],
    [value.webhooks, false],
    [value.components?.pathItems, false],
  ]) {
    if (!isRecord(pathMap)) continue;
    for (const [name, item] of Object.entries(pathMap)) {
      if ((pathKeysOnly && !name.startsWith("/")) || !isRecord(item)) continue;
      if (Object.hasOwn(item, "$ref") && Object.keys(item).length > 1)
        reject("UNSUPPORTED_PATH_ITEM_REF_SIBLINGS");
      for (const [method, operation] of Object.entries(item)) {
        if (!methods.has(method) || typeof operation?.operationId !== "string")
          continue;
        if (operationIds.has(operation.operationId))
          reject("DUPLICATE_OPERATION_ID");
        operationIds.add(operation.operationId);
      }
    }
  }
  referenceGate(references);
  return version;
}
