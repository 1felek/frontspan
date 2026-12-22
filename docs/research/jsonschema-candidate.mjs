// #116 isolated candidate; never imported by production, CI or the CLI.
// Only run with pre-staged pinned synthetic fixtures and the trusted schema artifacts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { readFileSync } from "node:fs";
import {
  createRequire,
  registerHooks,
  syncBuiltinESMExports,
} from "node:module";
import { isIP } from "node:net";
import { resolve, join } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { TextEncoder } from "node:util";
import { URL } from "node:url";
// Resolve the existing public Node-only export as a core package self-reference,
// matching the production worker's resolution pattern. Build core first; no
// raw TypeScript transform, duplicated parser, or private source import.
const coreManifest = new URL(
  "../../packages/core/package.json",
  import.meta.url,
).href;
const hook = registerHooks({
  resolve(specifier, context, next) {
    return next(
      specifier,
      specifier === "@frontspan/core/strict-json" &&
        context.parentURL === import.meta.url
        ? { ...context, parentURL: coreManifest }
        : context,
    );
  },
});
const { parseStrictJson } = await (async () => {
  try {
    return await import("@frontspan/core/strict-json");
  } finally {
    hook.deregister();
  }
})();

const require = createRequire(import.meta.url);
const log = (...xs) => process.stdout.write(xs.join(" ") + "\n");
const [packageRootArg, metaArg, suiteArg, mode = "cases"] =
  process.argv.slice(2);
assert(
  packageRootArg && metaArg && suiteArg,
  "Expected package root, Draft 4 schema path, and test-suite directory.",
);
const packageRoot = resolve(packageRootArg);
const suiteRoot = resolve(suiteArg);
function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}
const verifiedFiles = {
  ".editorconfig":
    "0f7ccc548b61f149e1f365867ddaacf4c2fc1c497231c027721fe8f5da2fd9a4",
  LICENSE: "d8677215c6a06c7e47ddfb1aa10002b5f4ddb9116736b762864d014be6ee971e",
  "README.md":
    "5215a523d0d524ca22508ee30897e98a26e5881fcc507bf43afa2ef5cc0cf3a1",
  "lib/attribute.js":
    "5ab2a7ae9b51cc7d2242a60ff52cac38b67dc7007e68ec2b39744047c10dc269",
  "lib/helpers.js":
    "69fef90bacc712a7e19696997bfa7fe857341b2fec0718ae8ce7b27b3acb68e6",
  "lib/index.d.ts":
    "c4f14496c33e271fdb86a102fa8d5417abd19eef2c50c003dd9b1d324ce4e4b2",
  "lib/index.js":
    "e0b8c4eacc1d1529b4d74255aead87ad13e4ca4c14b30355d07f3b8f6e75006e",
  "lib/scan.js":
    "67b90565133aecb737a9c30d1d90207a86eaa6ddf9324b6de7fcea2f16b40626",
  "lib/validator.js":
    "bba94419cf048bb70fe897d8095daf18e5fd7f629f0ab98069ad0ab07598a096",
  "package.json":
    "2127f29395b1c163c1408b19cbb18dd1426a0e2577e3c04a1d7173858d7ed7bb",
};
for (const [file, hash] of Object.entries(verifiedFiles)) {
  assert.equal(
    digest(readFileSync(join(packageRoot, file))),
    hash,
    "Unexpected candidate bytes: " + file,
  );
}
const { Validator, ValidatorResult } = require(
  join(packageRoot, "lib/index.js"),
);
const readPinnedJson = (path, hash) => {
  const bytes = readFileSync(path);
  assert.equal(digest(bytes), hash, "Unexpected trusted artifact");
  return JSON.parse(bytes);
};
const meta = readPinnedJson(
  resolve(metaArg),
  "e1489d0b4755f02793302591d3fcb8f07b6893a82a94f24895f8e4edf11b82e2",
);
const swagger = readPinnedJson(
  new URL(
    "../../packages/openapi/src/resolve/swagger-2.0.schema.json",
    import.meta.url,
  ),
  "b36871c8016292c5e66dd3b203e69aeff98bfef97e0b3c67c1909036095586a5",
);
// jsonschema's additional-property check indexes schema.properties without an
// own-key check. Use null-prototype *trusted schema maps* so inherited names
// cannot be mistaken for declared properties. Do not modify authored input,
// schema keywords/values, global prototypes, or the verified artifact bytes.
function hardenTrustedPropertyMaps(schema) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return;
  for (const kind of ["properties", "patternProperties", "definitions"]) {
    if (!Object.hasOwn(schema, kind)) continue;
    const map = schema[kind];
    assert(map && typeof map === "object" && !Array.isArray(map));
    if (kind === "properties") Object.setPrototypeOf(map, null);
    for (const child of Object.values(map)) hardenTrustedPropertyMaps(child);
  }
  for (const kind of [
    "items",
    "additionalItems",
    "additionalProperties",
    "not",
  ]) {
    if (!Object.hasOwn(schema, kind)) continue;
    const child = schema[kind];
    if (Array.isArray(child)) child.forEach(hardenTrustedPropertyMaps);
    else hardenTrustedPropertyMaps(child);
  }
  for (const kind of ["allOf", "anyOf", "oneOf"]) {
    if (Object.hasOwn(schema, kind))
      schema[kind].forEach(hardenTrustedPropertyMaps);
  }
  if (Object.hasOwn(schema, "dependencies")) {
    for (const child of Object.values(schema.dependencies))
      hardenTrustedPropertyMaps(child);
  }
}
for (const schema of [meta, swagger]) {
  const original = JSON.stringify(schema);
  hardenTrustedPropertyMaps(schema);
  assert.equal(
    JSON.stringify(schema),
    original,
    "Trusted schema content changed",
  );
}
function readCases(kind) {
  const hashes = {
    uri: "852fa69ece584c1f63a81686ed4b42ebfeb7437132d5f92d01399b7303ec8ba9",
    email: "1af7cdb9b22cda7962758754fd95ce8d9561a227d3e53604eaad2c7909b7b519",
  };
  assert(Object.hasOwn(hashes, kind));
  return readPinnedJson(
    join(suiteRoot, "tests/draft4/optional/format", kind + ".json"),
    hashes[kind],
  );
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
function createCandidate() {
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
      throw Error("Unexpected format: " + schema.format);
    }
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
const v = createCandidate();
const options = () => ({ disableFormat: false, allowUnknownAttributes: false });
if (!v.validate(swagger, meta, options()).valid)
  throw Error("Invalid Swagger schema");
function check(input) {
  return v.validate(input, swagger, options()).valid;
}

const freeze = (o) => {
  if (o && typeof o === "object") {
    Object.values(o).forEach(freeze);
    Object.freeze(o);
  }
  return o;
};
if (mode === "compose") {
  // Research-only entry; never call production importSwaggerOffline with a
  // different validator or replace its macOS supervisor. Exercise the trusted
  // test seam with the unmodified real resolver and decoder.
  assert(
    process.argv.length === 7,
    "Expected prepared synthetic-fixture directory",
  );
  const directory = resolve(process.argv[6]);
  const accessed = [];
  const old = {
    lstatSync: fs.lstatSync,
    openSync: fs.openSync,
    realpathSync: fs.realpathSync,
  };
  try {
    fs.lstatSync = function (p, ...args) {
      accessed.push(["stat", String(p)]);
      return old.lstatSync(p, ...args);
    };
    fs.openSync = function (p, ...args) {
      accessed.push(["open", String(p)]);
      return old.openSync(p, ...args);
    };
    fs.realpathSync = function (p, ...args) {
      accessed.push(["realpath", String(p)]);
      return old.realpathSync(p, ...args);
    };
    fs.realpathSync.native = function (p, ...args) {
      accessed.push(["realpath.native", String(p)]);
      return old.realpathSync.native(p, ...args);
    };
    syncBuiltinESMExports();
    const { resolveOffline, importSwaggerOffline } =
      await import("../../packages/openapi/dist/resolve/index.js");
    const cases = [
      ["valid-fragment.json", null, true, 1],
      ["valid-local.json", null, true, 1],
      ["remote.json", "REF_FORBIDDEN", true, 1],
      ["ungranted.json", "REF_FORBIDDEN", false, 1, "model.json"],
      ["bad-escape.json", "REF_INVALID", true, 1],
      ["bad-pointer.json", "REF_INVALID", true, 1],
      ["raw-space.json", "REF_FORBIDDEN", true, 1, "bad file.json"],
      ["dangling.json", "REF_UNRESOLVED", true, 1],
      ["invalid-root.json", "OAS_ORIGINAL_INVALID", true, 1, "unread.json"],
      ["valid-full-ref.json", null, true, 2],
      ["invalid-full-ref.json", "REF_DOCUMENT_VALIDATION", true, 2],
      ["unsupported.json", "OAS_UNSUPPORTED_DIALECT", true, 0],
      ["valid.yaml", null, true, 1],
      ["invalid.yaml", "OAS_ORIGINAL_INVALID", true, 1],
    ];
    for (const [name, expected, granted, expectedCalls, forbidden] of cases) {
      accessed.length = 0;
      let calls = 0;
      const result = resolveOffline(
        {
          resourceId: "research",
          rootFile: join(directory, name),
          allowedRoots: granted ? [{ id: "contracts", directory }] : [],
        },
        ({ document, dialect }) => {
          calls++;
          assert.equal(dialect, "2.0");
          assert(Object.isFrozen(document));
          assert.equal(Object.getPrototypeOf(document), null);
          return check(document);
        },
        true,
      );
      const actual = result.ok ? null : result.diagnostics[0]?.code;
      log(
        name,
        "expected",
        expected ?? "accepted",
        "actual",
        actual ?? "accepted",
        "calls",
        calls,
      );
      assert.equal(actual, expected);
      assert.equal(calls, expectedCalls);
      if (expected) assert(!Object.hasOwn(result, "value"));
      if (forbidden)
        assert(!accessed.some(([, p]) => p === join(directory, forbidden)));
      if (result.ok) assert(result.value.dialect === "2.0");
    }
    const { normalize } =
      await import("../../packages/openapi/dist/normalize/index.js");
    const { select } =
      await import("../../packages/openapi/dist/select/index.js");
    const intents = [
      {
        id: "catalog.get-item",
        domain: "catalog",
        name: "getItem",
        resourceId: "research",
        source: { method: "GET", path: "/catalog/items/{itemId}" },
        execution: { mode: "direct" },
        response: { kind: "data" },
        query: { kind: "none" },
        policyRef: "catalog.get-item",
      },
      {
        id: "orders.create",
        domain: "orders",
        name: "createOrder",
        resourceId: "research",
        source: { method: "POST", path: "/orders" },
        execution: { mode: "direct" },
        response: { kind: "data" },
        query: { kind: "none" },
        policyRef: "orders.create",
      },
    ];
    const selection = (name, chosen) => {
      const result = resolveOffline(
        {
          resourceId: "research",
          rootFile: join(directory, name),
          allowedRoots: [],
        },
        ({ document }) => check(document),
        true,
      );
      assert(result.ok, JSON.stringify(result.diagnostics));
      const normalized = normalize(result.value);
      assert(normalized.ok, JSON.stringify(normalized.diagnostics));
      return select(
        normalized.value.catalog,
        chosen,
        normalized.value.operationFindings,
      );
    };
    for (const f of ["catalog-swagger-2.0.json", "catalog-swagger-2.0.yaml"]) {
      const a = selection(f, intents),
        b = selection(f, intents);
      assert(a.ok, JSON.stringify(a.diagnostics));
      assert(b.ok);
      assert.deepEqual(a, b);
      assert.deepEqual(Object.keys(a.value.endpoints).sort(), [
        "catalog.get-item",
        "orders.create",
      ]);
      assert.equal(Object.keys(a.value.sources.research.operations).length, 2);
      const missing = selection(f, [
        { ...intents[0], source: { method: "GET", path: "/missing" } },
      ]);
      assert(!missing.ok);
      assert.equal(missing.diagnostics[0].code, "IR_OPERATION_NOT_FOUND");
      log(
        "selection",
        f,
        "deterministic, exactly 2 endpoints; missing selection rejected",
      );
    }
    // Linux production adapter must still fail closed, not substitute this
    // research candidate. It cannot open a source before the platform gate.
    if (process.platform !== "darwin") {
      accessed.length = 0;
      const outcome = importSwaggerOffline({
        resourceId: "research",
        rootFile: join(directory, "valid-fragment.json"),
        allowedRoots: [],
      });
      assert(!outcome.ok);
      assert.equal(outcome.diagnostics[0].code, "OAS_VALIDATOR_UNAVAILABLE");
      assert(
        !accessed.some(([, p]) => p === join(directory, "valid-fragment.json")),
      );
      log("production unsupported-host gate preserved");
    }
    log("RESOLVER", cases.length, "/", cases.length);
  } finally {
    Object.assign(fs, old);
    syncBuiltinESMExports();
  }
} else if (mode === "cases") {
  const base = () => ({
    swagger: "2.0",
    info: { title: "Test", version: "1" },
    paths: {},
  });
  const set = (o, p, x) => {
    let a = o;
    for (const k of p.slice(0, -1)) a = a[k] ??= {};
    a[p.at(-1)] = x;
  };
  const sites = [
    ["contact URL", ["info", "contact", "url"], base],
    [
      "license URL",
      ["info", "license", "url"],
      () => ({
        ...base(),
        info: { ...base().info, license: { name: "test" } },
      }),
    ],
    ["external docs", ["externalDocs", "url"], base],
    ...[
      ["implicit", "authorizationUrl"],
      ["password", "tokenUrl"],
      ["application", "tokenUrl"],
      ["accessCode", "authorizationUrl"],
      ["accessCode", "tokenUrl"],
    ].map(([flow, field]) => [
      flow + " " + field,
      ["securityDefinitions", "auth", field],
      () => ({
        ...base(),
        securityDefinitions: {
          auth: {
            type: "oauth2",
            flow,
            ...(flow === "implicit" || flow === "accessCode"
              ? { authorizationUrl: "https://example.invalid/auth" }
              : {}),
            ...(flow !== "implicit"
              ? { tokenUrl: "https://example.invalid/token" }
              : {}),
          },
        },
      }),
    ]),
  ];
  const cases = [];
  const add = (name, x, valid) => cases.push({ name, x, valid });
  for (const [name, path, make] of sites) {
    for (const { description, data, valid } of readCases("uri")
      .flatMap((g) => g.tests)
      .filter((t) => typeof t.data === "string")) {
      const x = make();
      set(x, path, data);
      add(name + ": " + description, x, valid);
    }
  }
  for (const { description, data, valid } of readCases("email")
    .flatMap((g) => g.tests)
    .filter((t) => typeof t.data === "string")) {
    const x = base();
    set(x, ["info", "contact", "email"], data);
    add("email: " + description, x, valid);
  }
  for (const [en, valid] of [
    [[{}, []], true],
    [[[], {}], true],
    [[{ 0: 1 }, [1]], true],
    [[[1], { 0: 1 }], true],
    [[{}, {}], false],
    [[[], []], false],
    [
      [
        { a: 1, b: 2 },
        { b: 2, a: 1 },
      ],
      false,
    ],
    [[{ valueOf: 1 }, { valueOf: 1 }], false],
    [[{ toString: 1 }, { toString: 2 }], true],
    [[0, -0], false],
  ]) {
    const x = base();
    x.definitions = { X: { enum: en } };
    add("enum array: " + JSON.stringify(en), x, valid);
  }
  for (const [pattern, valid] of [
    ["[", false],
    ["^[a-z]+$", true],
  ]) {
    const x = base();
    x.definitions = { X: { type: "string", pattern } };
    add("regex " + pattern, x, valid);
  }

  // Preserve the three source Swagger fixtures and reject the three unsupported
  // dialect fixtures without converting them.
  for (const [name, valid] of [
    ["catalog-order/swagger-2.0.json", true],
    ["edge-cases/form-data.swagger-2.0.json", true],
    ["sprint-3-direct/swagger-2.0.json", true],
    ["catalog-order/openapi-3.0.json", false],
    ["catalog-order/openapi-3.1.json", false],
    ["edge-cases/unsupported-dialect.openapi-3.2.json", false],
  ]) {
    const x = JSON.parse(
      readFileSync(
        new URL("../../fixtures/contracts/" + name, import.meta.url),
        "utf8",
      ),
    );
    add(name, x, valid);
  }
  add("missing info", { swagger: "2.0", paths: {} }, false);
  add("wrong version", { ...base(), swagger: "3.0" }, false);
  add("unknown root field", { ...base(), unexpected: 1 }, false);
  add(
    "missing response description",
    {
      ...base(),
      paths: {
        "/item": {
          get: { responses: { 200: { schema: { type: "string" } } } },
        },
      },
    },
    false,
  );
  add(
    "duplicate tags",
    { ...base(), tags: [{ name: "a" }, { name: "a" }] },
    false,
  );
  add(
    "distinct tags",
    { ...base(), tags: [{ name: "a" }, { name: "b" }] },
    true,
  );
  add(
    "duplicate security",
    { ...base(), security: [{ valueOf: [] }, { valueOf: [] }] },
    false,
  );
  add(
    "distinct method-named security",
    { ...base(), security: [{ valueOf: [] }, { toString: [] }] },
    true,
  );
  const multipart = JSON.parse(
    readFileSync(
      new URL(
        "../../fixtures/contracts/edge-cases/form-data.swagger-2.0.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  multipart.paths["/documents"].post.parameters.push(
    JSON.parse(
      JSON.stringify(multipart.paths["/documents"].post.parameters[0]),
    ),
  );
  add("duplicate multipart parameter", multipart, false);

  const results = [];
  for (const c of cases) {
    for (const repr of ["ordinary", "strict-parser"]) {
      const serialized = JSON.stringify(c.x);
      const d = freeze(
        repr === "ordinary"
          ? JSON.parse(serialized)
          : parseStrictJson(serialized),
      );
      let actual;
      try {
        actual = check(d);
      } catch (e) {
        actual = "THREW " + e.message;
      }
      results.push({
        name: c.name,
        repr,
        expected: c.valid,
        actual,
        match: actual === c.valid && JSON.stringify(d) === serialized,
      });
    }
  }
  log(
    "SWAGGER-SITES",
    results.filter((r) => r.match).length,
    "/",
    results.length,
  );
  for (const r of results.filter((r) => !r.match)) log(JSON.stringify(r));
  assert(
    results.every((r) => r.match),
    "Swagger cases failed",
  );

  const v2 = createCandidate();
  for (const ref of [
    "https://example.invalid/missing",
    "file:///nonexistent/schema.json",
  ]) {
    assert.throws(() => v2.validate({}, { $ref: ref }), /no such schema/);
  }
  log("Two unresolved trusted references rejected");
} else if (mode === "own-property") {
  const keys = [
    "toString",
    "valueOf",
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "__defineGetter__",
    "__lookupGetter__",
  ];
  let total = 0;
  for (const target of [
    "root",
    "info",
    "contact",
    "operation",
    "property-map",
  ]) {
    for (const key of [...keys, "x-test", "constructor", "__proto__"]) {
      const d = {
        swagger: "2.0",
        info: { title: "Synthetic", version: "1" },
        paths: {},
      };
      let object = d;
      if (target === "info") object = d.info;
      if (target === "contact") object = d.info.contact = {};
      if (target === "operation") {
        d.paths["/x"] = { get: { responses: { 200: { description: "OK" } } } };
        object = d.paths["/x"].get;
      }
      if (target === "property-map") {
        d.definitions = { X: { type: "object", properties: {} } };
        object = d.definitions.X.properties;
      }
      Object.defineProperty(object, key, {
        value: target === "property-map" ? { type: "string" } : 123,
        enumerable: true,
      });
      const text = JSON.stringify(d);
      if (key === "constructor" || key === "__proto__") {
        assert.throws(() => parseStrictJson(text), {
          code: "CFG_FORBIDDEN_KEY",
        });
        total++;
        continue;
      }
      const input = freeze(parseStrictJson(text));
      const expected = target === "property-map" || key === "x-test";
      assert.equal(check(input), expected, target + "/" + key);
      assert.equal(JSON.stringify(input), text);
      total++;
      if (target === "property-map") {
        const invalid = {
          swagger: "2.0",
          info: { title: "Synthetic", version: "1" },
          paths: {},
          definitions: { X: { type: "object", properties: { [key]: 123 } } },
        };
        assert.equal(
          check(freeze(parseStrictJson(JSON.stringify(invalid)))),
          false,
          "invalid schema-valued property " + key,
        );
        total++;
      }
    }
  }
  log("OWN-PROPERTY", total, "/", total);
} else {
  const original = (paths = {}) => ({
    swagger: "2.0",
    info: { title: "Synthetic", version: "1" },
    paths,
  });
  const shape = mode;
  let expected = true,
    x = original();
  if (shape === "3200-valid" || shape === "1200-invalid") {
    let n = shape === "3200-valid" ? 3200 : 1200;
    x = original(
      Object.fromEntries(
        Array.from({ length: n }, (_, n) => [
          "/items/" + n,
          {
            get: {
              operationId: "item" + n,
              responses: {
                200: {
                  description: "Synthetic catalog response. ".repeat(5),
                  schema: {
                    type: "object",
                    properties: {
                      id: { type: "integer" },
                      label: { type: "string" },
                    },
                  },
                },
              },
            },
          },
        ]),
      ),
    );
    if (shape === "1200-invalid") {
      for (const p of Object.values(x.paths))
        delete p.get.responses[200].description;
      expected = false;
    }
  } else if (shape === "4000-unique" || shape === "4000-dupe") {
    x.tags = Array.from({ length: 4000 }, (_, i) => ({
      name: "synthetic" + i,
    }));
    if (shape === "4000-dupe") {
      x.tags[3999] = { ...x.tags[0] };
      expected = false;
    }
  } else throw Error("unknown fixture");
  const text = JSON.stringify(x);
  const bytes = new TextEncoder().encode(text);
  const start = performance.now();
  const d = freeze(parseStrictJson(text));
  const actual = check(d);
  const elapsed = performance.now() - start;
  log(
    JSON.stringify({
      shape,
      bytes: bytes.length,
      expected,
      actual,
      ms: Math.round(elapsed),
      rss: process.memoryUsage().rss,
    }),
  );
  assert.equal(actual, expected);
}
