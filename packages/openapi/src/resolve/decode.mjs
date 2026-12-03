import { TextDecoder } from "node:util";
import { parseStrictJson, StrictJsonError } from "@frontspan/core/strict-json";
import {
  CORE_SCHEMA,
  defineScalarTag,
  floatCoreTag,
  intCoreTag,
  load,
  NOT_RESOLVED,
  realMapTag,
  YAMLException,
} from "js-yaml";

/** @typedef {import('../internal/contracts.js').Json} Json */

const messages = {
  UNSUPPORTED_FORMAT: "Unsupported document format.",
  DOCUMENT_BYTES: "Document byte limit exceeded.",
  UTF8: "Document is not valid UTF-8.",
  JSON_PARSE: "Invalid JSON document.",
  JSON_DUPLICATE_KEY: "Duplicate JSON object key.",
  YAML_PARSE: "Invalid or unsupported YAML document.",
  YAML_DUPLICATE_KEY: "Duplicate YAML mapping key.",
  YAML_ALIAS: "YAML aliases are not allowed.",
  YAML_MERGE_KEY: "YAML merge keys are not allowed.",
  YAML_NON_STRING_KEY: "YAML mapping keys must be strings.",
  FORBIDDEN_KEY: "Forbidden document key.",
  NON_JSON_VALUE: "Document contains a non-JSON value.",
  DEPTH: "Document depth limit exceeded.",
  NODES: "Document node limit exceeded.",
};

export class DecodeError extends Error {
  /** @param {keyof typeof messages} code */
  constructor(code) {
    super(messages[code]);
    this.name = "DecodeError";
    /** @readonly */
    this.code = code;
    Object.defineProperty(this, "code", {
      writable: false,
      configurable: false,
    });
  }
}

const utf8 = new TextDecoder("utf-8", { fatal: true });
const forbiddenKeys = new Set(["__proto__", "constructor", "prototype"]);

// Catch plain numeric spellings that Core might otherwise fall back to resolving
// as strings (e.g. overflow). Only strict JSON numeric syntax is supported;
// quote these spellings or use an explicit string tag to retain them as text.
const yamlNumberLike =
  /^[+-]?(?:(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:e[+-]?[0-9]+)?|0(?:b[01]+|o[0-7]+|x[0-9a-f]+)|\.(?:inf|nan))$/iu;

/** @param {typeof intCoreTag} tag */
function strictNumberTag(tag) {
  return defineScalarTag(tag.tagName, {
    ...tag,
    resolve(source, isExplicit, tagName) {
      const resolved = tag.resolve(source, isExplicit, tagName);
      if (resolved === NOT_RESOLVED) {
        // The float resolver is the last implicit numeric candidate. Don't let
        // overflow or unsupported numeric syntax pass via the string fallback.
        if (
          isExplicit ||
          tag !== floatCoreTag ||
          !yamlNumberLike.test(source)
        ) {
          return NOT_RESOLVED;
        }
      } else if (!Number.isFinite(resolved)) {
        throw new DecodeError("NON_JSON_VALUE");
      }

      // Use the authored scalar, not the potentially rounded Core result.
      try {
        const value = parseStrictJson(source);
        if (typeof value === "number") return value;
      } catch (error) {
        if (!(error instanceof StrictJsonError)) throw error;
      }
      throw new DecodeError("YAML_PARSE");
    },
  });
}

const yamlSchema = CORE_SCHEMA.withTags(
  realMapTag,
  strictNumberTag(intCoreTag),
  strictNumberTag(floatCoreTag),
);

/** @param {string} text */
function parseJson(text) {
  try {
    return parseStrictJson(text);
  } catch (error) {
    if (error instanceof StrictJsonError) {
      switch (error.code) {
        case "CFG_DUPLICATE_KEY":
          throw new DecodeError("JSON_DUPLICATE_KEY");
        case "CFG_FORBIDDEN_KEY":
          throw new DecodeError("FORBIDDEN_KEY");
        case "CFG_LIMIT_EXCEEDED":
          throw new DecodeError("DEPTH");
      }
    }
    throw new DecodeError("JSON_PARSE");
  }
}

/**
 * @param {string} text
 * @param {number} depth
 */
function parseYaml(text, depth) {
  // js-yaml 5.5.0 can also charge a leaf and parser lookahead. The walk below
  // imposes the exact container-depth limit on the constructed value.
  const maxDepth = depth + 2;
  try {
    return load(text, {
      schema: yamlSchema,
      json: false,
      maxDepth,
      maxAliases: 0,
      maxTotalMergeKeys: 0,
    });
  } catch (error) {
    if (error instanceof DecodeError) throw error;
    if (error instanceof YAMLException) {
      switch (error.reason) {
        case "aliases exceeded maxAliases (0)":
          throw new DecodeError("YAML_ALIAS");
        case "duplicated mapping key":
          throw new DecodeError("YAML_DUPLICATE_KEY");
        case `nesting exceeded maxDepth (${maxDepth})`:
          throw new DecodeError("DEPTH");
      }
    }
    throw new DecodeError("YAML_PARSE");
  }
}

/**
 * The caller validates ceilings. Depth counts enclosing containers (including
 * a container root); nodes count values, including the root, but not keys.
 * @param {Uint8Array} bytes
 * @param {"json" | "yaml"} format
 * @param {{documentBytes: number, depth: number, nodes: number}} limits
 * @returns {{json: Json, nodes: number}}
 */
export function decodeDocument(bytes, format, limits) {
  if (format !== "json" && format !== "yaml") {
    throw new DecodeError("UNSUPPORTED_FORMAT");
  }
  if (bytes.byteLength > limits.documentBytes) {
    throw new DecodeError("DOCUMENT_BYTES");
  }

  let text;
  try {
    text = utf8.decode(bytes);
  } catch {
    throw new DecodeError("UTF8");
  }

  let nodes = 0;
  const seenYaml = new WeakSet();

  /** @param {unknown} value @param {number} depth @returns {Json} */
  function visit(value, depth) {
    if (++nodes > limits.nodes) throw new DecodeError("NODES");
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      return value;
    }
    if (typeof value !== "object") throw new DecodeError("NON_JSON_VALUE");
    if (depth >= limits.depth) throw new DecodeError("DEPTH");

    if (format === "yaml") {
      if (seenYaml.has(value)) throw new DecodeError("YAML_ALIAS");
      seenYaml.add(value);
      if (Array.isArray(value)) {
        if (value.length > limits.nodes - nodes) throw new DecodeError("NODES");
        return value.map((item) => visit(item, depth + 1));
      }
      if (!(value instanceof Map)) throw new DecodeError("NON_JSON_VALUE");
      if (value.size > limits.nodes - nodes) throw new DecodeError("NODES");

      /** @type {Record<string, Json>} */
      const record = Object.create(null);
      for (const [key, item] of value) {
        if (typeof key !== "string")
          throw new DecodeError("YAML_NON_STRING_KEY");
        if (forbiddenKeys.has(key)) throw new DecodeError("FORBIDDEN_KEY");
        if (key === "<<") throw new DecodeError("YAML_MERGE_KEY");
        record[key] = visit(item, depth + 1);
      }
      return record;
    }

    // Core has already checked JSON keys and constructed null-prototype records.
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
    } else {
      const record = /** @type {Record<string, unknown>} */ (value);
      for (const key in record) visit(record[key], depth + 1);
    }
    return /** @type {Json} */ (value);
  }

  const value =
    format === "json" ? parseJson(text) : parseYaml(text, limits.depth);
  return { json: visit(value, 0), nodes };
}
