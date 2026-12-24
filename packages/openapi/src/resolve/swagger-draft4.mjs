import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";
import { isIP } from "node:net";
import { URL } from "node:url";
import { Validator, ValidatorResult } from "jsonschema";

const metaId = "http://json-schema.org/draft-04/schema#";
const swaggerId = "http://swagger.io/v2/schema.json#";

/** @param {string} name @param {number} expectedSize @param {string} expectedHash */
function loadSchema(name, expectedSize, expectedHash) {
  const file = openSync(new URL(name, import.meta.url), "r");
  const bytes = Buffer.allocUnsafe(expectedSize + 1);
  let size = 0;
  try {
    while (size < bytes.length) {
      const count = readSync(file, bytes, size, bytes.length - size, null);
      if (count === 0) break;
      size += count;
    }
  } finally {
    closeSync(file);
  }
  const artifact = bytes.subarray(0, size);
  if (
    size !== expectedSize ||
    createHash("sha256").update(artifact).digest("hex") !== expectedHash
  ) {
    throw new Error("Unexpected trusted schema artifact.");
  }
  return JSON.parse(artifact.toString("utf8"));
}

// jsonschema's additional-property check indexes schema.properties without an
// own-key check. Use null-prototype *trusted schema maps* so inherited names
// cannot be mistaken for declared properties. Do not modify authored input,
// schema keywords/values, global prototypes, or the verified artifact bytes.
function hardenTrustedPropertyMaps(schema, visit) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return;
  visit(schema);
  for (const kind of ["properties", "patternProperties", "definitions"]) {
    if (!Object.hasOwn(schema, kind)) continue;
    const map = schema[kind];
    assert(map && typeof map === "object" && !Array.isArray(map));
    if (kind === "properties") Object.setPrototypeOf(map, null);
    for (const child of Object.values(map))
      hardenTrustedPropertyMaps(child, visit);
  }
  for (const kind of [
    "items",
    "additionalItems",
    "additionalProperties",
    "not",
  ]) {
    if (!Object.hasOwn(schema, kind)) continue;
    const child = schema[kind];
    if (Array.isArray(child))
      child.forEach((entry) => hardenTrustedPropertyMaps(entry, visit));
    else hardenTrustedPropertyMaps(child, visit);
  }
  for (const kind of ["allOf", "anyOf", "oneOf"]) {
    if (Object.hasOwn(schema, kind))
      schema[kind].forEach((entry) => hardenTrustedPropertyMaps(entry, visit));
  }
  if (Object.hasOwn(schema, "dependencies")) {
    for (const child of Object.values(schema.dependencies))
      hardenTrustedPropertyMaps(child, visit);
  }
}

const regName = /^[A-Za-z0-9._~!$&'()*+,;=%-]*$/;
const userInfo = /^[A-Za-z0-9._~!$&'()*+,;=:%-]*$/;
const pathChars = /^[A-Za-z0-9._~!$&'()*+,;=:@/%-]*$/;
const queryChars = /^[A-Za-z0-9._~!$&'()*+,;=:@/?%-]*$/;
const future = /^v[0-9a-f]+\.[A-Za-z0-9._~!$&'()*+,;=:-]+$/i;
const clean = (s) => !/[^\x21-\x7e]/.test(s) && !/%(?![0-9A-Fa-f]{2})/.test(s);
function authority(input) {
  const parts = input.split("@");
  if (parts.length > 2) return false;
  if (parts.length === 2 && !userInfo.test(parts[0])) return false;
  const hostPort = parts.at(-1);
  if (hostPort.startsWith("[")) {
    const end = hostPort.indexOf("]");
    if (end < 0) return false;
    const host = hostPort.slice(1, end),
      tail = hostPort.slice(end + 1);
    // Zone IDs are not part of RFC 3986 IP-literal.
    return (
      !host.includes("%") &&
      (isIP(host) === 6 || future.test(host)) &&
      (!tail || /^:\d*$/.test(tail))
    );
  }
  const hp = hostPort.split(":");
  return (
    hp.length <= 2 &&
    regName.test(hp[0]) &&
    (hp.length === 1 || /^\d*$/.test(hp[1]))
  );
}
function uri(s) {
  if (!clean(s)) return false;
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(s);
  if (!scheme) return false;
  let rest = s.slice(scheme[0].length);
  const hash = rest.indexOf("#");
  if (hash >= 0) {
    if (!queryChars.test(rest.slice(hash + 1))) return false;
    rest = rest.slice(0, hash);
  }
  const query = rest.indexOf("?");
  if (query >= 0) {
    if (!queryChars.test(rest.slice(query + 1))) return false;
    rest = rest.slice(0, query);
  }
  if (rest.startsWith("//")) {
    const slash = rest.indexOf("/", 2);
    const a = slash < 0 ? rest.slice(2) : rest.slice(2, slash);
    if (!authority(a)) return false;
    rest = slash < 0 ? "" : rest.slice(slash);
  }
  return pathChars.test(rest);
}
const atom = /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+$/;
const label = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
function email(s) {
  if (/[^\x20-\x7e]/.test(s)) return false;
  const at = s.lastIndexOf("@");
  if (at <= 0 || at === s.length - 1) return false;
  const local = s.slice(0, at),
    domain = s.slice(at + 1);
  if (local.startsWith('"')) {
    if (local.length < 2 || !local.endsWith('"')) return false;
    for (let i = 1; i < local.length - 1; i++) {
      if (local[i] === "\\") {
        if (++i >= local.length - 1) return false;
      } else if (local[i] === '"') return false;
    }
  } else if (!local.split(".").every((a) => atom.test(a))) return false;
  if (domain.startsWith("[")) {
    if (!domain.endsWith("]")) return false;
    const literal = domain.slice(1, -1);
    return /^IPv6:/i.test(literal)
      ? !literal.includes("%") && isIP(literal.slice(5)) === 6
      : isIP(literal) === 4;
  }
  return domain.split(".").every((a) => label.test(a));
}
function regex(s) {
  try {
    new RegExp(s);
    return true;
  } catch {
    return false;
  }
}

const formats = Object.freeze({ uri, email, regex });
// JSON structural equality independent of prototype, key order, array/object
// distinction and legal method-like names. Numeric -0 and 0 compare equally.
function canonical(x) {
  if (
    x === null ||
    typeof x === "string" ||
    typeof x === "boolean" ||
    (typeof x === "number" && Number.isFinite(x))
  )
    return JSON.stringify(x);
  if (Array.isArray(x)) return "[" + x.map(canonical).join(",") + "]";
  if (x && typeof x === "object")
    return (
      "{" +
      Object.keys(x)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canonical(x[k]))
        .join(",") +
      "}"
    );
  throw Error("Expected finite JSON");
}
function createCandidate(meta) {
  const v = new Validator();
  function error(instance, schema, options, ctx, name) {
    const r = new ValidatorResult(instance, schema, options, ctx);
    r.addError({ name, message: "Failed " + name + " assertion" });
    return r;
  }
  // The keyword defines trusted subschemas; indexing is still done by Validator.
  v.attributes.definitions = () => undefined;
  v.attributes.format = function (instance, schema, options, ctx) {
    if (!Object.hasOwn(formats, schema.format)) {
      throw Error("Unexpected trusted format.");
    }
    // The existing Swagger gate treats authored pattern as a string; it does
    // not compile it. Keep regex assertions when validating the trusted schema.
    if (schema.format === "regex" && !options.frontspanTrustedSchema) return;
    if (typeof instance !== "string" || formats[schema.format](instance))
      return;
    return error(instance, schema, options, ctx, "format");
  };
  v.attributes.uniqueItems = function (instance, schema, options, ctx) {
    if (schema.uniqueItems !== true || !Array.isArray(instance)) return;
    const seen = new Set();
    for (const value of instance) {
      const key = canonical(value);
      if (seen.has(key))
        return error(instance, schema, options, ctx, "uniqueItems");
      seen.add(key);
    }
  };
  v.attributes.enum = function (instance, schema, options, ctx) {
    if (instance === undefined) return;
    if (!Array.isArray(schema.enum)) throw Error("Invalid trusted enum schema");
    const key = canonical(instance);
    if (!schema.enum.some((value) => canonical(value) === key))
      return error(instance, schema, options, ctx, "enum");
  };
  v.addSchema(meta, meta.id);
  return v;
}

function verifyTrustedSchema(root, meta, swagger) {
  const before = JSON.stringify(root);
  hardenTrustedPropertyMaps(root, (schema) => {
    if (
      Object.hasOwn(schema, "format") &&
      !Object.hasOwn(formats, schema.format)
    ) {
      throw new Error("Unexpected trusted format.");
    }
    if (!Object.hasOwn(schema, "$ref")) return;
    const [uri, pointer, ...rest] = schema.$ref.split("#");
    let target =
      uri === ""
        ? root
        : uri === metaId.slice(0, -1)
          ? meta
          : uri === swaggerId.slice(0, -1)
            ? swagger
            : undefined;
    if (
      !target ||
      typeof pointer !== "string" ||
      rest.length ||
      (pointer && !pointer.startsWith("/"))
    ) {
      throw new Error("Unexpected trusted reference.");
    }
    for (const token of pointer ? pointer.slice(1).split("/") : []) {
      const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
      if (
        target === null ||
        typeof target !== "object" ||
        !Object.hasOwn(target, key)
      ) {
        throw new Error("Unresolved trusted reference.");
      }
      target = target[key];
    }
    if (
      target === null ||
      typeof target !== "object" ||
      Array.isArray(target)
    ) {
      throw new Error("Unexpected trusted reference target.");
    }
  });
  assert.equal(JSON.stringify(root), before, "Trusted schema content changed.");
}

export function compileSchema() {
  const meta = loadSchema(
    "./draft-04.schema.json",
    4357,
    "e1489d0b4755f02793302591d3fcb8f07b6893a82a94f24895f8e4edf11b82e2",
  );
  const swagger = loadSchema(
    "./swagger-2.0.schema.json",
    40247,
    "b36871c8016292c5e66dd3b203e69aeff98bfef97e0b3c67c1909036095586a5",
  );
  if (
    meta.id !== metaId ||
    swagger.id !== swaggerId ||
    swagger.$schema !== metaId
  ) {
    throw new Error("Unexpected trusted schema identity.");
  }
  verifyTrustedSchema(meta, meta, swagger);
  verifyTrustedSchema(swagger, meta, swagger);
  const validator = createCandidate(meta);
  const options = { disableFormat: false, allowUnknownAttributes: false };
  if (
    validator.validate(swagger, meta, {
      ...options,
      frontspanTrustedSchema: true,
    }).valid !== true
  ) {
    throw new Error("Invalid trusted Swagger schema.");
  }
  return (document) => {
    const { valid } = validator.validate(document, swagger, options);
    if (typeof valid !== "boolean")
      throw new Error("Invalid Swagger validator verdict.");
    return valid;
  };
}
