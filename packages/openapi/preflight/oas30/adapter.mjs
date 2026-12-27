// Private counterpart of src/resolve/swagger-draft4.mjs. Keep the shipped
// Swagger profile (including its different pattern policy) unchanged.
import assert from "node:assert/strict";
import { isIP } from "node:net";
import { Validator, ValidatorResult } from "jsonschema";
import { loadSchemas } from "./assets.mjs";

const metaId = "http://json-schema.org/draft-04/schema#";
const documentId = "https://spec.openapis.org/oas/3.0/schema/2021-09-28";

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

// RFC 3986 section 4.2: colon in the first segment requires a scheme.
// A synthetic scheme lets us check other relative parts without resolving.
function uriReference(s) {
  const first = s.search(/[:/?#]/);
  return uri(s[first] === ":" ? s : "x:" + s);
}
const formats = Object.freeze({
  uri,
  email,
  regex,
  "uri-reference": uriReference,
});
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
    if (typeof instance !== "string") return;
    if (
      schema.format === "regex" &&
      !options.frontspanTrustedSchema &&
      instance.length > 4096
    )
      return error(instance, schema, options, ctx, "format");
    if (formats[schema.format](instance)) return;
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

// Count only schema positions, never keyword-like names inside property maps.
const metaKeywords = {
  id: 1,
  $schema: 1,
  definitions: 1,
  description: 1,
  type: 25,
  $ref: 24,
  default: 11,
  anyOf: 5,
  minItems: 4,
  additionalProperties: 4,
  items: 3,
  uniqueItems: 3,
  minimum: 2,
  properties: 1,
  dependencies: 1,
  allOf: 1,
  enum: 1,
  exclusiveMinimum: 1,
  format: 1,
};
const documentKeywords = {
  id: 1,
  $schema: 1,
  definitions: 1,
  type: 197,
  $ref: 105,
  additionalProperties: 54,
  patternProperties: 42,
  properties: 38,
  oneOf: 35,
  required: 33,
  default: 29,
  format: 20,
  enum: 17,
  items: 16,
  description: 12,
  not: 10,
  minimum: 7,
  uniqueItems: 5,
  allOf: 4,
  pattern: 3,
  minProperties: 3,
  minItems: 2,
  maxProperties: 2,
  exclusiveMinimum: 1,
};

function verifyTrustedSchema(
  root,
  expectedKeywords,
  expectedDefinitions,
  expectedFormats,
) {
  const before = JSON.stringify(root);
  const counts = Object.create(null);
  const targets = new Set();
  const keywords = Object.create(null);
  hardenTrustedPropertyMaps(root, (schema) => {
    for (const key of Object.keys(schema))
      keywords[key] = (keywords[key] ?? 0) + 1;
    if (Object.hasOwn(schema, "format")) {
      assert(Object.hasOwn(formats, schema.format));
      counts[schema.format] = (counts[schema.format] ?? 0) + 1;
    }
    if (!Object.hasOwn(schema, "$ref")) return;
    if (root.id === metaId && schema.$ref === "#") return;
    const match = /^#\/definitions\/([A-Za-z0-9]+)$/.exec(schema.$ref);
    assert(match && Object.hasOwn(root.definitions, match[1]));
    const target = root.definitions[match[1]];
    assert(target && typeof target === "object" && !Array.isArray(target));
    targets.add(match[1]);
  });
  assert.deepEqual({ ...keywords }, expectedKeywords);
  assert.equal(Object.keys(root.definitions).length, expectedDefinitions);
  assert.equal(targets.size, expectedDefinitions);
  assert.deepEqual({ ...counts }, expectedFormats);
  assert.equal(JSON.stringify(root), before);
}

export function compileSchema() {
  const { meta, schema } = loadSchemas();
  assert.equal(meta.id, metaId);
  assert.equal(meta.$schema, metaId);
  assert.equal(schema.id, documentId);
  assert.equal(schema.$schema, metaId);
  verifyTrustedSchema(meta, metaKeywords, 5, { regex: 1 });
  verifyTrustedSchema(schema, documentKeywords, 39, {
    "uri-reference": 17,
    uri: 1,
    email: 1,
    regex: 1,
  });
  const validator = createCandidate(meta);
  const options = { disableFormat: false, allowUnknownAttributes: false };
  assert.equal(
    validator.validate(schema, meta, {
      ...options,
      frontspanTrustedSchema: true,
    }).valid,
    true,
  );
  validator.addSchema(schema, schema.id);
  assert.equal(validator.unresolvedRefs.length, 0);
  return (document) => {
    const { valid } = validator.validate(document, schema, options);
    assert.equal(typeof valid, "boolean");
    return valid;
  };
}
