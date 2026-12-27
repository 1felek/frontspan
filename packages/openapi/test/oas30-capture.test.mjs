import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readSync,
  renameSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { TextDecoder } from "node:util";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { decodeOriginal } from "../preflight/oas30/decode.mjs";
import { captureOriginal } from "../preflight/oas30/capture.mjs";

// Capture orchestration only. Neither double is structural admission evidence.
const { preflightValidator, validate, validForms } = vi.hoisted(() => ({
  preflightValidator: vi.fn(),
  validate: vi.fn(),
  validForms: vi.fn(),
}));
vi.mock("../preflight/oas30/validator.mjs", () => ({ preflightValidator }));
vi.mock("../preflight/oas30/forms.mjs", () => ({ validForms }));

vi.mock("node:fs", async (original) => {
  const fs = await original();
  return { ...fs, readSync: vi.fn(fs.readSync) };
});

function frozen(value) {
  if (value && typeof value === "object") {
    expect(Object.isFrozen(value)).toBe(true);
    for (const child of Object.values(value)) frozen(child);
  }
}

for (const format of ["json", "yaml"]) {
  describe(format, () => {
    const decode = (text) => decodeOriginal(Buffer.from(text), format);
    const document = (version, num = "0") =>
      format === "json"
        ? `{"openapi":${version},"x-n":[${num}]}`
        : `openapi: ${version}\nx-n: [${num}]\n`;
    test("admits only the five exact original version strings", () => {
      for (const patch of [0, 1, 2, 3, 4]) {
        const version = `3.0.${patch}`;
        const root = decode(document(JSON.stringify(version)));
        expect(root.openapi).toBe(version);
        frozen(root);
        for (const suffix of ["-rc", " ", "\n"]) {
          expect(() =>
            decode(document(JSON.stringify(version + suffix))),
          ).toThrow();
        }
      }
      for (const version of [
        "3.0",
        '"3.0.00"',
        '"3.0.5"',
        '"3.1.0"',
        '"3.2.0"',
        '"2.0"',
        "null",
      ]) {
        expect(() => decode(document(version))).toThrow();
      }
      for (const text of [
        "{}",
        '{"openapi":"3.0.0","swagger":null}',
        '{"openapi":"3.0.0","openapi":"3.0.0"}',
        '{"openapi":"3.0.1","constructor":1}',
      ]) {
        expect(() => decode(text)).toThrow();
      }
    });
    test("checks original decimals, including zero, rounding ties and exponent cancellation", () => {
      const number = (token) => decode(document('"3.0.1"', token))["x-n"][0];
      for (const token of [
        "-0",
        "-0.000e-999999999999999999999",
        "0e+999999999999999999999",
      ])
        expect(number(token)).toBe(0);
      for (const token of [
        "0.1",
        "-12.34000",
        "9007199254740991",
        "-9007199254740991.00",
        "1.23456789012345670000",
        "5e-324",
        "50.0E-325",
        "2.2250738585072014e-308",
        "1.0000000000000002",
        "0.30000000000000004",
        `1${"0".repeat(10000)}e-10000`,
      ])
        expect(number(token)).toBe(Number(token));
      for (const token of [
        "9007199254740992",
        "-9007199254740993",
        "9007199254740990.9",
        "1e309",
        "1e-999999999999999999999",
        "4e-324",
        "0.10000000000000001",
        "1.0000000000000001",
        "0.30000000000000005",
        "123456789012345678e-18",
        "01",
        "+1",
        "0x12",
        ".inf",
      ])
        expect(() => number(token)).toThrow();
      expect(number('"0.10000000000000001"')).toBe("0.10000000000000001");
    });
    test("enforces byte, container and value-node ceilings", () => {
      const text = document('"3.0.0"');
      expect(decode(text.padEnd(1024 ** 2)).openapi).toBe("3.0.0");
      expect(() => decode(text.padEnd(1024 ** 2 + 1))).toThrow();
      const nested = (depth) =>
        document('"3.0.0"', "[".repeat(depth) + "0" + "]".repeat(depth));
      expect(decode(nested(62)).openapi).toBe("3.0.0");
      expect(() => decode(nested(63))).toThrow();
      const nodes = (size) =>
        document('"3.0.0"', Array(size).fill("0").join(","));
      expect(decode(nodes(99997))["x-n"]).toHaveLength(99997);
      expect(() => decode(nodes(99998))).toThrow();
      expect(() => decodeOriginal(Buffer.from([0xff]), format)).toThrow();
    });
  });
}

test("does not sniff, follow aliases, merge, coerce keys or honor unsafe tags", () => {
  const yaml = "openapi: 3.0.4\n";
  expect(() => decodeOriginal(Buffer.from(yaml), "json")).toThrow();
  expect(() => decodeOriginal(Buffer.from(yaml), "yml")).toThrow();
  for (const extra of [
    "1: x",
    "x: &v [1]\ny: *v",
    "<<: {x: 1}",
    "x: !!js/function hi",
    "x: !!float 0.10000000000000001",
    "x: !!int 9007199254740993",
    "x: !!float .NaN",
    "x: 1\nx: 2",
  ]) {
    expect(() => decodeOriginal(Buffer.from(yaml + extra), "yaml")).toThrow();
  }
});

const digest = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const source =
  '{"openapi":"3.0.4","info":{"title":"Synthetic","version":"1"},"paths":{}}\n';
const config = { schemaVersion: 1, project: { name: "synthetic" } };
const endpoint = {
  schemaVersion: 1,
  id: "items.list",
  domain: "items",
  name: "listItems",
  resourceId: "items",
  source: { method: "GET", path: "/items" },
  execution: { mode: "types-only" },
  query: { kind: "none" },
  response: { kind: "data" },
};
const endpointPath = "frontspan/endpoints/items/list.json";
const resourcePath = "frontspan/resources/items.json";

describe("configured original capture", () => {
  let projectRoot;
  function put(path, data) {
    const file = join(projectRoot, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
  }
  function project(path = "contracts/items.json", text = source) {
    put("frontspan.config.json", config);
    put(resourcePath, {
      schemaVersion: 1,
      id: "items",
      kind: "http",
      contract: { kind: "file", path },
    });
    put(endpointPath, endpoint);
    put(path, text);
    return {
      projectRoot,
      rootFile: join(projectRoot, path),
      expectedRawDigest: digest(text),
      evidence: [],
    };
  }
  beforeEach(() => {
    projectRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "oas30-")));
    vi.resetAllMocks();
    preflightValidator.mockReturnValue(() => validate);
    validate.mockReturnValue(true);
    validForms.mockReturnValue(true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(projectRoot, { recursive: true, force: true });
  });
  async function refusal(input, code, phase = "load") {
    const result = await captureOriginal(input);
    expect(result).toEqual({
      ok: false,
      diagnostics: [
        { code, phase, severity: "error", message: expect.any(String) },
      ],
    });
    frozen(result);
    expect(JSON.stringify(result)).not.toContain(projectRoot);
    expect(JSON.stringify(result)).not.toContain("SECRET");
  }
  // Observe both Core's asynchronous descriptor reads and the synchronous capture.
  async function observe(file, text, onRead) {
    const target = lstatSync(file, { bigint: true });
    const events = [];
    function record(stat, count) {
      if (stat.dev === target.dev && stat.ino === target.ino && count)
        events.push(["read", count]);
    }
    const handle = await open(file);
    const prototype = Object.getPrototypeOf(handle);
    await handle.close();
    const read = prototype.read;
    vi.spyOn(prototype, "read").mockImplementation(async function (...args) {
      const result = await read.apply(this, args);
      record(fstatSync(this.fd, { bigint: true }), result.bytesRead);
      onRead?.();
      return result;
    });
    const fs = await vi.importActual("node:fs");
    readSync.mockImplementation((fd, ...args) => {
      const count = fs.readSync(fd, ...args);
      record(fstatSync(fd, { bigint: true }), count);
      return count;
    });
    const decode = TextDecoder.prototype.decode;
    vi.spyOn(TextDecoder.prototype, "decode").mockImplementation(function (
      bytes,
      ...args
    ) {
      if (bytes && Buffer.from(bytes).equals(Buffer.from(text)))
        events.push("decode");
      return decode.call(this, bytes, ...args);
    });
    return events;
  }
  const manifest =
    '{"name":"@synthetic/offline","version":"1.0.0","exports":{"./frontspan-preset.json":"./frontspan-preset.json"}}';
  const preset = '{"schemaVersion":1,"defaults":{},"policy":{}}';
  function withPreset(input, packageDirectory = "installed") {
    const pin = { package: "@synthetic/offline", version: "1.0.0" };
    put("frontspan.config.json", { ...config, presets: [pin] });
    put(join(packageDirectory, "package.json"), manifest);
    put(join(packageDirectory, "frontspan-preset.json"), preset);
    input.evidence = [
      { ...pin, packageDirectory, expectedDigest: digest(preset) },
    ];
  }
  test.each([
    "frontspan.config.json",
    resourcePath,
    endpointPath,
    "frontspan/environments/dev.json",
    "installed/package.json",
    "installed/frontspan-preset.json",
  ])("does not read or decode a grant hard-linked to %s", async (path) => {
    const input = project();
    withPreset(input);
    if (path.includes("environments")) put(path, "SECRET");
    const file = join(projectRoot, path);
    rmSync(input.rootFile);
    linkSync(file, input.rootFile);
    const events = await observe(file, readFileSync(file));
    const result = await captureOriginal(input);
    expect(events).toEqual([]);
    expect(result.diagnostics[0].code).toBe("OAS_RESOURCE_INVALID");
    expect(validate).not.toHaveBeenCalled();
  });
  test.for([
    ["installed", "INSTALLED"],
    ["café", "cafe\u0301"],
  ])(
    "checks real filesystem aliases of %s before metadata reads",
    async ([stored, alias], { skip }) => {
      const input = project(`${stored}/package.json`);
      withPreset(input, stored);
      const alternate = join(projectRoot, alias, "package.json");
      const stat = lstatSync(alternate, {
        bigint: true,
        throwIfNoEntry: false,
      });
      if (!stat) return skip("volume distinguishes these names");
      expect(stat.ino).toBe(lstatSync(input.rootFile, { bigint: true }).ino);
      input.rootFile = realpathSync.native(input.rootFile);
      input.evidence[0].packageDirectory = alias;
      const events = await observe(input.rootFile, manifest);
      await refusal(input, "OAS_RESOURCE_INVALID");
      expect(events).toEqual([]);
    },
  );
  test("checks custom config directories before Core can decode the grant", async () => {
    const input = project("custom/domain/other.json");
    put("frontspan.config.json", { ...config, paths: { endpoints: "custom" } });
    const events = await observe(input.rootFile, source);
    await refusal(input, "OAS_RESOURCE_INVALID");
    expect(events).toEqual([]);
  });
  test("refuses replacement of the grant during configuration even with matching bytes", async () => {
    const input = project();
    put("replacement", source);
    const change = vi
      .fn()
      .mockImplementationOnce(() =>
        renameSync(join(projectRoot, "replacement"), input.rootFile),
      );
    const events = await observe(input.rootFile, source, change);
    await refusal(input, "OAS_RESOURCE_INVALID");
    expect(change).toHaveBeenCalled();
    expect(events).toEqual([]);
  });
  test.each(["directory", "manifest"])(
    "refuses %s substitution before capture",
    async (kind) => {
      const input = project();
      withPreset(input);
      const change = vi.fn().mockImplementationOnce(() => {
        if (kind === "directory") {
          const dir = dirname(input.rootFile);
          renameSync(dir, join(projectRoot, "old"));
          mkdirSync(dir);
          renameSync(join(projectRoot, "old/items.json"), input.rootFile);
        } else {
          const file = join(projectRoot, "installed/package.json");
          renameSync(file, join(projectRoot, "old"));
          linkSync(input.rootFile, file);
        }
      });
      const events = await observe(input.rootFile, source, change);
      await refusal(input, "OAS_RESOURCE_INVALID");
      expect(change).toHaveBeenCalled();
      expect(events).toEqual([]);
    },
  );
  test("reads once, decodes only on pin match, and permits unrelated hard links", async () => {
    const input = project();
    withPreset(input);
    renameSync(
      join(projectRoot, "frontspan/resources"),
      join(projectRoot, "custom"),
    );
    put("frontspan.config.json", {
      ...config,
      paths: { resources: "custom" },
      presets: [{ package: "@synthetic/offline", version: "1.0.0" }],
    });
    linkSync(input.rootFile, join(projectRoot, "unrelated"));
    const events = await observe(input.rootFile, source);
    await refusal(
      { ...input, expectedRawDigest: digest("wrong") },
      "OAS_RAW_PIN_MISMATCH",
    );
    expect(events).toEqual([["read", Buffer.byteLength(source)]]);
    events.length = 0;
    expect((await captureOriginal(input)).ok).toBe(true);
    expect(events).toEqual([
      ["read", Buffer.byteLength(source)],
      "decode",
      "decode",
    ]);
    expect(validate).toHaveBeenCalledTimes(1);
  });
  test("preflights even before reading input options", async () => {
    preflightValidator.mockImplementation(() => {
      throw new Error(projectRoot);
    });
    const get = vi.fn();
    await refusal(new Proxy({}, { get }), "OAS_VALIDATOR_UNAVAILABLE", "parse");
    expect(get).not.toHaveBeenCalled();
  });
  test("binds configured path and pin before decoding; no partial data", async () => {
    const input = project("contracts/items.json", "SECRET");
    await refusal(
      { ...input, expectedRawDigest: undefined },
      "OAS_RAW_PIN_REQUIRED",
    );
    await refusal(
      { ...input, rootFile: join(projectRoot, "other.json") },
      "REF_FORBIDDEN",
    );
    await refusal(
      { ...input, expectedRawDigest: digest(source) },
      "OAS_RAW_PIN_MISMATCH",
    );
    await refusal(input, "OAS_ORIGINAL_INVALID", "parse");
    await refusal(
      project("contracts/items.json", source.replace("3.0.4", "3.0.5")),
      "OAS_UNSUPPORTED_DIALECT",
      "parse",
    );
    await refusal(
      project("contracts/items.json", source.padEnd(1024 ** 2 + 1)),
      "REF_LIMIT",
    );
    await refusal(project("contracts/items.txt"), "REF_DOCUMENT_FORMAT");
    expect(validate).not.toHaveBeenCalled();
  });
  test("rejects linked parents, linked leaves and directory leaves", async () => {
    const input = project();
    const dir = dirname(input.rootFile);
    rmSync(input.rootFile);
    symlinkSync(join(projectRoot, "frontspan.config.json"), input.rootFile);
    await refusal(input, "OAS_RESOURCE_INVALID");
    rmSync(input.rootFile);
    mkdirSync(input.rootFile);
    await refusal(input, "OAS_RESOURCE_INVALID");
    rmSync(dir, { recursive: true });
    symlinkSync(projectRoot, dir);
    await refusal(input, "REF_FORBIDDEN");
    expect(validate).not.toHaveBeenCalled();
  });
  test("requires offline explicit selection and identity data", async () => {
    const input = project();
    for (const change of [
      { query: { kind: "query" } },
      { response: { kind: "empty" } },
      { response: { kind: "data", mapping: { data: "/items" } } },
      { execution: { mode: "direct" } },
    ]) {
      put(endpointPath, { ...endpoint, ...change });
      await refusal(input, "OAS_RESOURCE_INVALID");
    }
    rmSync(join(projectRoot, endpointPath));
    await refusal(input, "OAS_RESOURCE_INVALID");
    expect(validate).not.toHaveBeenCalled();
  });
  test("verifies actual preset bytes and enforces effective policy", async () => {
    const input = project();
    const pin = { package: "@synthetic/offline", version: "1.0.0" };
    const packageDirectory = "node_modules/@synthetic/offline";
    const path = "./frontspan-preset.json";
    put("frontspan.config.json", { ...config, presets: [pin] });
    put(join(packageDirectory, "package.json"), {
      name: pin.package,
      version: pin.version,
      exports: { [path]: path },
    });
    const install = (policy) => {
      const bytes = JSON.stringify({ schemaVersion: 1, defaults: {}, policy });
      put(join(packageDirectory, path), bytes);
      return [{ ...pin, packageDirectory, expectedDigest: digest(bytes) }];
    };
    const evidence = install({ allowedExecutionModes: ["types-only"] });
    await refusal(input, "OAS_RESOURCE_INVALID");
    const approved = evidence[0].expectedDigest;
    const pending = captureOriginal({ ...input, evidence });
    evidence[0].expectedDigest = digest("SECRET");
    expect((await pending).ok).toBe(true);
    evidence[0].expectedDigest = approved;
    const denied = install({ deniedMethods: ["GET"] });
    await refusal({ ...input, evidence }, "OAS_RESOURCE_INVALID");
    await refusal({ ...input, evidence: denied }, "OAS_RESOURCE_INVALID");
    expect(validate).toHaveBeenCalledTimes(1);
  });
  test("passes exactly the pinned original to the worker and returns frozen deterministic evidence", async () => {
    for (const ext of ["json", "yaml", "yml"]) {
      const text =
        ext === "json"
          ? source
          : "openapi: 3.0.4\ninfo: {title: Synthetic, version: '1'}\npaths: {}\n";
      const input = project(`contracts/items.${ext}`, text);
      const result = await captureOriginal(input);
      expect(result).toEqual({
        ok: true,
        diagnostics: [],
        value: {
          resourceId: "items",
          rootDocumentId: "root",
          dialect: "3.0.4",
          rawDigest: digest(text),
          json: JSON.parse(source),
        },
      });
      frozen(result);
      expect(await captureOriginal(input)).toEqual(result);
      expect(validate).toHaveBeenLastCalledWith({
        bytes: Buffer.from(text),
        format: ext === "json" ? "json" : "yaml",
      });
    }
  });
  test("uses the single captured buffer even after the source changes", async () => {
    const input = project();
    validForms.mockImplementationOnce(() => {
      writeFileSync(input.rootFile, "SECRET");
      return true;
    });
    const result = await captureOriginal(input);
    expect(result.ok).toBe(true);
    expect(validate).toHaveBeenCalledExactlyOnceWith({
      bytes: Buffer.from(source),
      format: "json",
    });
    await refusal(input, "OAS_RAW_PIN_MISMATCH");
  });
  test("rejects forms and structural failures and redacts worker errors", async () => {
    const input = project();
    validForms.mockReturnValueOnce(false);
    await refusal(input, "OAS_ORIGINAL_INVALID", "parse");
    validate.mockReturnValueOnce(false);
    await refusal(input, "OAS_ORIGINAL_INVALID", "parse");
    for (const code of [
      "OAS_VALIDATOR_WORKER",
      "OAS_VALIDATOR_TIMEOUT",
      "OAS_VALIDATOR_OUTPUT",
      "OAS_VALIDATOR_IPC",
      "SECRET",
    ]) {
      validate.mockImplementationOnce(() => {
        throw Object.assign(new Error(projectRoot), { code });
      });
      await refusal(
        input,
        code === "SECRET" ? "OAS_VALIDATOR_WORKER" : code,
        "parse",
      );
    }
  });
});
