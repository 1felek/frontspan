import type { ContractIR, Origin, SourceContract } from "@frontspan/core";
import { portablePath } from "../internal/validation.js";

export type ResourceSnapshot = {
  snapshotVersion: 1;
  irVersion: 1;
  source: SourceContract & { version: "2.0" };
  basePath: string;
  schemas: ContractIR["schemas"];
  blockedOperations: string[];
  endpoints: ContractIR["endpoints"];
};

type Check = (value: unknown) => boolean;
type Row = Record<string, unknown>;
const record = (value: unknown): value is Row =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const row = (
  value: unknown,
  required: Record<string, Check>,
  optional: Record<string, Check> = {},
) =>
  record(value) &&
  Object.entries(required).every(
    ([key, test]) => Object.hasOwn(value, key) && test(value[key]),
  ) &&
  Object.entries(value).every(
    ([key, child]) =>
      Object.hasOwn(required, key) ||
      (Object.hasOwn(optional, key) && optional[key](child)),
  );
const array = (value: unknown): value is unknown[] => Array.isArray(value);
const list =
  (test: Check): Check =>
  (value) =>
    array(value) && value.every(test);
const map =
  (key: Check, child: Check): Check =>
  (value) =>
    record(value) &&
    Object.entries(value).every(([k, v]) => key(k) && child(v));
const str = (value: unknown): value is string => typeof value === "string";
const text = (value: unknown): value is string =>
  str(value) && value.length > 0 && !/\p{Cc}/u.test(value);
const bool = (value: unknown) => typeof value === "boolean";
const num = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const count = (value: unknown) =>
  num(value) && Number.isSafeInteger(value) && value >= 0;
const one =
  (...values: unknown[]): Check =>
  (value) =>
    values.includes(value);
const match =
  (re: RegExp): Check =>
  (value) =>
    str(value) && re.test(value);
const slug = match(/^[a-z][a-z0-9-]{0,62}$/u);
const digest = match(/^sha256:[a-f0-9]{64}$/u);
const endpointId = match(/^[a-z][a-z0-9-]{0,62}\.[a-z][a-z0-9-]{0,62}$/u);
const method = one("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS");
const route = (value: unknown) =>
  text(value) &&
  /^\/(?!\/)[^?#\\]*$/u.test(value) &&
  !/[{}]/u.test(value.replaceAll(/\{[^/{}]+\}/gu, ""));
const pointer = (value: unknown) =>
  value === "" ||
  (text(value) && value.startsWith("/") && !/~(?![01])/u.test(value));
const token = match(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u);
const basePath = (value: unknown) =>
  str(value) &&
  /^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\/?)?$/u.test(value) &&
  !value.split("/").some((part) => part === "." || part === "..");

// Mirror the identity rules of the normalized Swagger media view. Parse only
// wire labels, never schema text, and keep the original spelling for evidence.
export function mediaIdentity(contentType: string) {
  if (/[\p{Cc}]/u.test(contentType.replaceAll("\t", ""))) return;
  const start = contentType.indexOf(";");
  const base = (start < 0 ? contentType : contentType.slice(0, start))
    .trim()
    .toLowerCase();
  const parts = base.split("/");
  if (parts.length !== 2 || !parts.every(token)) return;
  const params = new Map<string, string>();
  const field =
    /[ \t]*;[ \t]*([^=;\s]+)[ \t]*=[ \t]*(?:("(?:[^"\\\r\n]|\\[^\r\n])*")|([^;\s]+))[ \t]*/guy;
  let cursor = start < 0 ? contentType.length : start;
  while (cursor < contentType.length) {
    field.lastIndex = cursor;
    const entry = field.exec(contentType);
    if (
      !entry ||
      !token(entry[1]) ||
      (entry[3] !== undefined && !token(entry[3]))
    )
      return;
    const name = entry[1].toLowerCase();
    const value =
      entry[2] === undefined
        ? entry[3]
        : entry[2].slice(1, -1).replaceAll(/\\(.)/gu, "$1");
    if (params.has(name)) return;
    params.set(name, name === "charset" ? value.toLowerCase() : value);
    cursor = field.lastIndex;
  }
  return {
    base,
    key: JSON.stringify([
      base,
      [...params.keys()].sort().map((key) => [key, params.get(key)]),
    ]),
  };
}
const status = match(/^(?:[1-5][0-9]{2}|default)$/u);
const anyJson: Check = () => true; // Already bounded, strict, canonical JSON at the codec boundary.

function documentId(value: unknown): boolean {
  if (value === "root") return true;
  if (!str(value) || !value.startsWith("[")) return false;
  try {
    const tuple: unknown = JSON.parse(value);
    return (
      array(tuple) &&
      tuple.length === 3 &&
      tuple[0] === "local" &&
      slug(tuple[1]) &&
      str(tuple[2]) &&
      portablePath(tuple[2]) &&
      !tuple[2].includes("%") &&
      JSON.stringify(tuple) === value
    );
  } catch {
    return false;
  }
}

const origin = (value: unknown) =>
  row(value, {
    resourceId: slug,
    documentId,
    pointer,
    sourceVersion: one("2.0"),
  });
const ids = list(text);
const unique = <T>(values: readonly T[]) =>
  new Set(values).size === values.length;
const stringSet = (value: unknown) =>
  array(value) && value.every(text) && unique(value);
const orderedSet = (value: unknown) =>
  array(value) &&
  value.every(text) &&
  value.every((item, index) => index === 0 || value[index - 1] < item);
const parameter = (value: unknown) =>
  row(value, {
    name: text,
    in: one("path", "query", "header"),
    required: bool,
    schema: text,
    style: text,
    explode: bool,
    allowReserved: one(false),
    origin,
  });
const media = list((value) =>
  row(value, { contentType: str }, { schema: text }),
);
const request = (value: unknown) => row(value, { required: bool, media });
const response = (value: unknown) =>
  row(value, { status, media, headers: map(token, text) });
const operation = (value: unknown) =>
  row(
    value,
    {
      id: text,
      method,
      path: route,
      tags: orderedSet,
      origin,
      parameters: list(parameter),
      responses: list(response),
      security: list(map(text, stringSet)),
    },
    { operationId: text, deprecated: bool, request },
  );
const scheme = (value: unknown) =>
  row(value, { kind: one("http"), scheme: one("basic") }) ||
  row(value, { kind: one("apiKey"), name: text, in: one("header", "query") }) ||
  row(value, {
    kind: one("oauth2"),
    metadata: (data) =>
      row(data, {
        flow: one(
          "implicit",
          "password",
          "clientCredentials",
          "authorizationCode",
        ),
        scopes: orderedSet,
      }),
  });
const source = (value: unknown) =>
  row(value, {
    id: slug,
    resourceId: slug,
    kind: one("openapi"),
    version: one("2.0"),
    documentDigest: digest,
    operations: map(text, operation),
    securitySchemes: map(text, scheme),
  });
const constraints = (value: unknown) =>
  row(
    value,
    {},
    {
      minLength: count,
      maxLength: count,
      pattern: str,
      minimum: num,
      maximum: num,
      exclusiveMinimum: num,
      exclusiveMaximum: num,
      multipleOf: (n) => num(n) && n > 0,
      minItems: count,
      maxItems: count,
      uniqueItems: bool,
      minProperties: count,
      maxProperties: count,
    },
  );
const schema = (value: unknown) =>
  row(
    value,
    { id: text, origin },
    {
      booleanSchema: bool,
      ref: text,
      types: (v) =>
        array(v) &&
        orderedSet(v) &&
        v.length >= 1 &&
        v.length <= 2 &&
        v.filter((type) => type !== "null").length === 1 &&
        v.every(
          one(
            "string",
            "number",
            "integer",
            "boolean",
            "null",
            "array",
            "object",
          ),
        ),
      enum: list(anyJson),
      const: anyJson,
      properties: map(str, text),
      required: orderedSet,
      additionalProperties: (v) => bool(v) || text(v),
      items: text,
      prefixItems: ids,
      allOf: ids,
      anyOf: ids,
      oneOf: ids,
      discriminator: (v) => row(v, { property: text, mapping: map(str, text) }),
      readOnly: bool,
      writeOnly: bool,
      format: text,
      constraints,
      unsupported: list(pointer),
    },
  );
const endpoint = (value: unknown) =>
  row(
    value,
    {
      id: endpointId,
      domain: slug,
      name: match(/^[a-z][A-Za-z0-9]*$/u),
      source: (v) => row(v, { resourceId: slug, operationId: text }),
      execution: (v) =>
        row(v, { mode: one("direct") }) ||
        row(v, { mode: one("types-only") }) ||
        row(v, { mode: one("proxy"), method, path: route }),
      parameters: list(parameter),
      success: list(response),
      errors: list(response),
      responseKind: one("data", "empty", "binary"),
      query: (v) =>
        row(
          v,
          { kind: one("query", "mutation", "none") },
          { invalidates: list(endpointId) },
        ),
      policyRef: (v) => slug(v) || endpointId(v),
    },
    { request, responseMapping: (v) => row(v, {}, { data: one("") }) },
  );

export function snapshotShape(value: unknown): value is ResourceSnapshot {
  return row(value, {
    snapshotVersion: one(1),
    irVersion: one(1),
    source,
    basePath,
    schemas: map(text, schema),
    blockedOperations: orderedSet,
    endpoints: map(endpointId, endpoint),
  });
}

export function schemaIdentity({ resourceId, documentId, pointer }: Origin) {
  return JSON.stringify([resourceId, documentId, pointer]);
}
