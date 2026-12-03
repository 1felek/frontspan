import { inspect, TextEncoder } from "node:util";
import { describe, expect, test } from "vitest";
import { DecodeError, decodeDocument } from "../../src/resolve/decode.mjs";

const encoder = new TextEncoder();
const limits = { documentBytes: 1024 ** 2, depth: 64, nodes: 100_000 };

function decode(text, format, overrides) {
  return decodeDocument(encoder.encode(text), format, {
    ...limits,
    ...overrides,
  });
}

function expectDecodeError(run, code) {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(DecodeError);
    expect(error.code).toBe(code);
    return error;
  }
  throw new Error("Expected document decoding to fail.");
}

describe("decodeDocument", () => {
  test.each([
    [
      "json",
      '{"responses":{"200":["café",true,null,-0.0,{"toString":false}]}}',
    ],
    [
      "yaml",
      'responses:\n  "200": [café, true, null, -0.0, {toString: false}]',
    ],
  ])(
    "decodes %s as finite JSON, preserving data and counting values",
    (format, text) => {
      const { json, nodes } = decode(text, format);
      expect(json).toEqual({
        responses: { 200: ["café", true, null, -0, { toString: false }] },
      });
      expect(nodes).toBe(9);
      expect(Object.getPrototypeOf(json)).toBeNull();
      expect(Object.getPrototypeOf(json.responses)).toBeNull();
      expect(Object.getPrototypeOf(json.responses["200"][4])).toBeNull();
      expect(Object.is(json.responses["200"][3], -0)).toBe(true);
    },
  );

  test("does not infer the format or fall back from JSON to YAML", () => {
    expectDecodeError(() => decode("{}", "YAML"), "UNSUPPORTED_FORMAT");
    expectDecodeError(() => decode("{}", undefined), "UNSUPPORTED_FORMAT");
    expectDecodeError(() => decode("answer: 42", "json"), "JSON_PARSE");
    expect(decode("answer: 42", "yaml")).toEqual({
      json: { answer: 42 },
      nodes: 2,
    });
  });

  test.each(["json", "yaml"])(
    "admits %s bytes before decoding, with fatal UTF-8",
    (format) => {
      const malformed = Uint8Array.of(0x22, 0xc3, 0x28, 0x22);
      expectDecodeError(
        () => decodeDocument(malformed, format, limits),
        "UTF8",
      );
      expectDecodeError(
        () =>
          decodeDocument(malformed, format, { ...limits, documentBytes: 3 }),
        "DOCUMENT_BYTES",
      );
      expect(decode('"é"', format, { documentBytes: 4 })).toEqual({
        json: "é",
        nodes: 1,
      });
      expectDecodeError(
        () => decode('"é"', format, { documentBytes: 3 }),
        "DOCUMENT_BYTES",
      );
    },
  );

  test.each(["json", "yaml"])(
    "enforces exact %s depth and value-node limits",
    (format) => {
      const text = '{"array":[false,{}],"scalar":null}';
      expect(decode(text, format, { depth: 3, nodes: 5 }).nodes).toBe(5);
      expectDecodeError(() => decode(text, format, { depth: 2 }), "DEPTH");
      expectDecodeError(() => decode(text, format, { nodes: 4 }), "NODES");
      expectDecodeError(() => decode("[0,1,2]", format, { nodes: 1 }), "NODES");
      expect(decode("true", format, { depth: 0, nodes: 1 })).toEqual({
        json: true,
        nodes: 1,
      });
      expectDecodeError(() => decode("true", format, { nodes: 0 }), "NODES");

      const nested = (depth) => "[".repeat(depth) + "null" + "]".repeat(depth);
      expect(decode(nested(64), format).nodes).toBe(65);
      expectDecodeError(() => decode(nested(65), format), "DEPTH");
    },
  );

  test.each(["__proto__", "constructor", "prototype"])(
    "rejects the dangerous key %s in both formats",
    (key) => {
      expectDecodeError(
        () => decode(`[{"${key}":null}]`, "json"),
        "FORBIDDEN_KEY",
      );
      expectDecodeError(
        () => decode(`nested: {${key}: null}`, "yaml"),
        "FORBIDDEN_KEY",
      );
    },
  );

  test("uses strict JSON checks for decoded keys and finite numbers", () => {
    expectDecodeError(
      () => decode(String.raw`{"item":1,"\u0069tem":2}`, "json"),
      "JSON_DUPLICATE_KEY",
    );
    expectDecodeError(
      () => decode(String.raw`{"__pr\u006fto__":null}`, "json"),
      "FORBIDDEN_KEY",
    );
    expectDecodeError(() => decode("1e309", "json"), "JSON_PARSE");
  });

  test.each(["-0", "12.5e-2", "1E+308", "1.000", "200"])(
    "decodes the numeric scalar %s like JSON but rejects it as a YAML key",
    (scalar) => {
      expect(decode(scalar, "yaml")).toEqual(decode(scalar, "json"));
      expect(decode(`minLength: ${scalar}`, "yaml")).toEqual(
        decode(`{"minLength":${scalar}}`, "json"),
      );
      expectDecodeError(
        () => decode(`${scalar}: ok`, "yaml"),
        "YAML_NON_STRING_KEY",
      );
    },
  );

  test.each([
    "1.0000000000000001",
    "1e309",
    "-1e309",
    "1e-400",
    "9".repeat(309),
  ])(
    "rejects out-of-range or integer-rounding scalar %s without falling back to a YAML string",
    (scalar) => {
      expectDecodeError(() => decode(scalar, "json"), "JSON_PARSE");
      expectDecodeError(() => decode(scalar, "yaml"), "YAML_PARSE");
      expectDecodeError(
        () => decode(`minLength: ${scalar}`, "yaml"),
        "YAML_PARSE",
      );
      expectDecodeError(() => decode(`${scalar}: ok`, "yaml"), "YAML_PARSE");
    },
  );

  test.each([".inf", "-.Inf", ".nan"])(
    "rejects nonfinite YAML scalar %s as a root and as a key",
    (scalar) => {
      expectDecodeError(() => decode(scalar, "yaml"), "NON_JSON_VALUE");
      expectDecodeError(
        () => decode(`${scalar}: ok`, "yaml"),
        "NON_JSON_VALUE",
      );
    },
  );

  test.each(["+1", "01", ".5", "1.", "0x10", "0o10", "0b10"])(
    "rejects non-JSON numeric spelling %s unless it is a string",
    (scalar) => {
      expectDecodeError(() => decode(scalar, "yaml"), "YAML_PARSE");
      expectDecodeError(() => decode(`${scalar}: ok`, "yaml"), "YAML_PARSE");
      expect(decode(`'${scalar}'`, "yaml")).toEqual({ json: scalar, nodes: 1 });
    },
  );

  test("honors explicit core tags and quoted numeric-looking strings", () => {
    expect(decode("!!int -0", "yaml")).toEqual({ json: -0, nodes: 1 });
    expect(decode('!!float "2.5"', "yaml")).toEqual({ json: 2.5, nodes: 1 });
    expectDecodeError(
      () => decode('!!float "1.0000000000000001"', "yaml"),
      "YAML_PARSE",
    );
    expectDecodeError(() => decode("!!int 0x10", "yaml"), "YAML_PARSE");
    expect(decode("!!str 1e309", "yaml")).toEqual({ json: "1e309", nodes: 1 });
    expect(
      decode(
        `responses: {"200": '1.0000000000000001', '1e309': ".inf", 2XX: ok}`,
        "yaml",
      ),
    ).toEqual(
      decode(
        '{"responses":{"200":"1.0000000000000001","1e309":".inf","2XX":"ok"}}',
        "json",
      ),
    );
  });

  test.each([
    ["responses:\n  200: ok", "YAML_NON_STRING_KEY"],
    ['{"200": quoted, 200: unquoted}', "YAML_NON_STRING_KEY"],
    ["nested: {true: no}", "YAML_NON_STRING_KEY"],
    ["? [left, right]\n: value", "YAML_NON_STRING_KEY"],
    ['item: one\n"item": two', "YAML_DUPLICATE_KEY"],
    ["anchor: &name {value: 1}\ncopy: *name", "YAML_ALIAS"],
    ["&self [*self]", "YAML_ALIAS"],
    ["<<: {item: value}", "YAML_MERGE_KEY"],
    ['"<<": {item: value}', "YAML_MERGE_KEY"],
    ["!!merge '<<': {item: value}", "YAML_PARSE"],
    ["nested: !custom value", "YAML_PARSE"],
    ["---\ntrue\n---\nfalse", "YAML_PARSE"],
    ["nested: .inf", "NON_JSON_VALUE"],
    ["nested: .nan", "NON_JSON_VALUE"],
    ["nested: !!float 1e309", "YAML_PARSE"],
  ])("fails closed on YAML %j", (text, code) => {
    expectDecodeError(() => decode(text, "yaml"), code);
  });

  test.each([
    [
      "json",
      (key, value) => `{"${key}":"${value}","broken":}`,
      "JSON_PARSE",
      "Invalid JSON document.",
    ],
    [
      "yaml",
      (key, value) => `"${key}": !${value} "synthetic"`,
      "YAML_PARSE",
      "Invalid or unsupported YAML document.",
    ],
  ])(
    "redacts %s parser errors and keeps the code readonly",
    (format, input, code, message) => {
      const path = "/home/synthetic-user/private-contract.yaml";
      const secret = "syntheticSecret42";
      const error = expectDecodeError(
        () => decode(input(path, secret), format),
        code,
      );
      expect(error.name).toBe("DecodeError");
      expect(error.message).toBe(message);
      expect(error.cause).toBeUndefined();
      expect(inspect(error)).not.toContain(path);
      expect(inspect(error)).not.toContain(secret);
      expect(Reflect.set(error, "code", "REPLACED")).toBe(false);
      expect(Reflect.deleteProperty(error, "code")).toBe(false);
      expect(error.code).toBe(code);
    },
  );
});
