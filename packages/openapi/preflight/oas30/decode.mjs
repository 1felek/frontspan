import { TextDecoder } from "node:util";
import { isUint8Array } from "node:util/types";
import {
  CORE_SCHEMA,
  defineScalarTag,
  floatCoreTag,
  intCoreTag,
  load,
  NOT_RESOLVED,
  realMapTag,
} from "js-yaml";
import { decodeDocument } from "../../src/resolve/decode.mjs";

const limits = { documentBytes: 1024 ** 2, depth: 64, nodes: 100_000 };
const versions = new Set(["3.0.0", "3.0.1", "3.0.2", "3.0.3", "3.0.4"]);

function invalid() {
  throw new Error("Invalid original document.");
}

// Only grammar-checked number tokens and shortest finite Number strings enter.
// Hold trailing zeros as a count, never materialize a power of ten.
function decimal(token) {
  const negative = token[0] === "-";
  let i = negative ? 1 : 0;
  let fractional = false;
  let scale = 0;
  let zeros = 0;
  let digits = "";
  for (; i < token.length && token[i] !== "e" && token[i] !== "E"; i++) {
    const digit = token[i];
    if (digit === ".") {
      fractional = true;
      continue;
    }
    if (fractional) scale--;
    if (digit === "0") {
      if (digits) zeros++;
      continue;
    }
    if (digits.length + zeros >= 17) invalid();
    digits += "0".repeat(zeros) + digit;
    zeros = 0;
  }
  if (!digits) return "0";
  scale += zeros;
  if (i < token.length) {
    i++;
    const minus = token[i] === "-";
    if (minus || token[i] === "+") i++;
    let exponent = 0;
    for (; i < token.length; i++) {
      exponent = exponent * 10 + token.charCodeAt(i) - 48;
      if (exponent > token.length + 340) invalid();
    }
    scale += minus ? -exponent : exponent;
  }
  return `${negative ? "-" : ""}${digits}e${scale}`;
}

function checkNumber(source) {
  const authored = decimal(source);
  const value = Number(authored);
  if (
    !Number.isFinite(value) ||
    (Number.isInteger(value) && !Number.isSafeInteger(value)) ||
    decimal(String(value)) !== authored
  )
    invalid();
}

function checkedTag(tag) {
  return defineScalarTag(tag.tagName, {
    ...tag,
    resolve(source, explicit, name) {
      const candidate = tag.resolve(source, explicit, name);
      if (candidate !== NOT_RESOLVED) checkNumber(source);
      return candidate;
    },
  });
}

const schema = CORE_SCHEMA.withTags(
  realMapTag,
  checkedTag(intCoreTag),
  checkedTag(floatCoreTag),
);

function checkSources(text, format) {
  // The shared decoder has already enforced strict grammar, keys and bounds.
  // This second pass only observes original tokens; never adopt its tree.
  if (format === "json") {
    JSON.parse(text, (_key, value, context) => {
      if (typeof value === "number") checkNumber(context.source);
      return value;
    });
  } else {
    load(text, {
      schema,
      json: false,
      maxDepth: limits.depth + 2,
      maxAliases: 0,
      maxTotalMergeKeys: 0,
    });
  }
}

function freeze(value) {
  if (value === null || typeof value !== "object") return;
  for (const key of Object.keys(value)) {
    if (Object.is(value[key], -0)) value[key] = 0;
    else freeze(value[key]);
  }
  Object.freeze(value);
}

export function decodeOriginal(bytes, format) {
  let json;
  try {
    if (!isUint8Array(bytes)) invalid();
    ({ json } = decodeDocument(bytes, format, limits));
    checkSources(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      format,
    );
  } catch {
    invalid();
  }
  if (!versions.has(json?.openapi) || Object.hasOwn(json, "swagger")) {
    throw Object.assign(new Error("Unsupported original dialect."), {
      code: "OAS_UNSUPPORTED_DIALECT",
    });
  }
  freeze(json);
  return json;
}
