import assert from "node:assert/strict";
import { describe, expect, test, vi } from "vitest";
import { Budget, canonical, digest, limits, policyGate } from "./admission.mjs";
import { projectValidationInput, validateProjected } from "./projection.mjs";

const nullRecord = (fields) => Object.assign(Object.create(null), fields);

describe("validation-only plain-record projection", () => {
  test("preserves multipart fields, signed zero, and source identity and provenance", () => {
    const upload = Object.freeze(
      nullRecord({ in: "formData", name: "file", type: "file" }),
    );
    const parameters = Object.freeze([upload]);
    const consumes = Object.freeze(["multipart/form-data"]);
    const post = Object.freeze(nullRecord({ consumes, parameters }));
    const paths = Object.freeze(
      nullRecord({ "/upload": Object.freeze(nullRecord({ post })) }),
    );
    const source = Object.freeze(
      nullRecord({ swagger: "2.0", paths, "x-number": -0 }),
    );
    const document = Object.freeze({
      json: source,
      rawDigest: "sha256:synthetic",
    });
    const before = digest(canonical(document));
    const outcome = { valid: true, errors: [] };
    const validate = vi.fn((input) => {
      assert.deepEqual(input, {
        swagger: "2.0",
        paths: {
          "/upload": {
            post: {
              consumes: ["multipart/form-data"],
              parameters: [{ in: "formData", name: "file", type: "file" }],
            },
          },
        },
        "x-number": -0,
      });
      const copy = input.paths["/upload"].post;
      expect(copy.consumes).not.toBe(consumes);
      expect(copy.parameters).not.toBe(parameters);
      copy.parameters[0].type = "string";
      copy.parameters.push(null);
      input["x-number"] = 0;
      return outcome;
    });
    expect(validateProjected(document.json, validate)).toBe(outcome);
    expect(validate).toHaveBeenCalledTimes(1);
    expect(document.json).toBe(source);
    expect(source.paths).toBe(paths);
    expect(source.paths["/upload"].post).toBe(post);
    expect(post.parameters).toBe(parameters);
    expect(parameters[0]).toBe(upload);
    expect(Object.getPrototypeOf(source)).toBeNull();
    expect(Object.getPrototypeOf(upload)).toBeNull();
    expect(Object.getPrototypeOf(parameters)).toBe(Array.prototype);
    expect(Object.is(source["x-number"], -0)).toBe(true);
    expect(digest(canonical(document))).toBe(before);
  });

  test("preserves safe own shadowing keys and returns the exact validator failure", () => {
    const keys = {
      valueOf: "data",
      toString: null,
      hasOwnProperty: true,
      toJSON: "data",
    };
    const input = nullRecord({ "x-shadow": nullRecord(keys) });
    const errors = Array.from({ length: limits.diagnostics + 1 }, (_, i) => ({
      message: `error ${i}`,
    }));
    const failure = { valid: false, errors };
    const validate = vi.fn((projected) => {
      const shadow = projected["x-shadow"];
      assert.deepEqual(shadow, keys);
      for (const key of Object.keys(keys))
        expect(Object.hasOwn(shadow, key)).toBe(true);
      return failure;
    });
    expect(validateProjected(input, validate)).toBe(failure);
    expect(validate).toHaveBeenCalledTimes(1);
  });

  test("propagates a thrown validator error without retrying", () => {
    const error = new Error("candidate failure");
    const validate = vi.fn(() => {
      throw error;
    });
    assert.throws(
      () => validateProjected({}, validate),
      (thrown) => thrown === error,
    );
    expect(validate).toHaveBeenCalledTimes(1);
  });

  test.each(["__proto__", "constructor", "prototype"])(
    "rejects own %s before calling the validator",
    (key) => {
      const validate = vi.fn();
      expect(() => validateProjected([{ [key]: null }], validate)).toThrowError(
        expect.objectContaining({ code: "FORBIDDEN_KEY" }),
      );
      expect(validate).not.toHaveBeenCalled();
    },
  );

  test("rejects cyclic and shared objects", () => {
    const cyclic = {};
    cyclic.child = cyclic;
    const shared = [];
    for (const source of [cyclic, { first: shared, second: shared }])
      expect(() => projectValidationInput(source)).toThrowError(
        expect.objectContaining({ code: "SHARED_OR_CYCLIC_VALUE" }),
      );
  });

  test("rejects accessor properties and proxies without invoking their code", () => {
    const getter = vi.fn();
    const trap = vi.fn(() => Object.prototype);
    const proxy = new Proxy({}, { getPrototypeOf: trap });
    const data = {
      get field() {
        return getter();
      },
    };
    const array = Object.defineProperty([null], "0", { get: getter });
    for (const value of [data, array, proxy])
      expect(() => projectValidationInput(value)).toThrowError(
        expect.objectContaining({ code: "NON_JSON_VALUE" }),
      );
    expect(getter).not.toHaveBeenCalled();
    expect(trap).not.toHaveBeenCalled();
  });

  test("rejects non-JSON values, exotic prototypes, and non-JSON own keys", () => {
    for (const value of [
      NaN,
      Infinity,
      -Infinity,
      undefined,
      1n,
      Symbol(),
      () => {},
      new Date(0),
      new Map(),
      new Uint8Array(0),
      Object.create({ inherited: true }),
      { [Symbol()]: 0 },
      Object.defineProperty({}, "hidden", { value: null }),
      Array(1),
      Object.assign([null], { extra: true }),
    ])
      expect(() => projectValidationInput({ nested: value })).toThrowError(
        expect.objectContaining({ code: "NON_JSON_VALUE" }),
      );
  });

  test("counts the root and primitive children toward the node limit", () => {
    const validate = vi.fn((copy) => copy.length);
    expect(
      validateProjected(Array(limits.nodes - 1).fill(null), validate),
    ).toBe(limits.nodes - 1);
    expect(() =>
      validateProjected(Array(limits.nodes).fill(null), validate),
    ).toThrowError(expect.objectContaining({ code: "NODES" }));
    expect(validate).toHaveBeenCalledTimes(1);
  });

  test("bounds enclosing arrays and records at the same depth as admission", () => {
    let source = -0;
    for (let i = 0; i < limits.depth; i++)
      source = i % 2 ? { child: source } : [source];
    const validate = vi.fn((copy) => assert.deepEqual(copy, source));
    validateProjected(source, validate);
    expect(() => validateProjected([source], validate)).toThrowError(
      expect.objectContaining({ code: "DEPTH" }),
    );
    expect(validate).toHaveBeenCalledTimes(1);
  });
});

function gate(fields) {
  const value = {
    openapi: "3.1.0",
    info: { title: "Synthetic", version: "1.0.0" },
    ...fields,
  };
  return policyGate({ value, ...new Budget().inspect(value) });
}

describe("Path Item ref siblings policy", () => {
  const ref = "#/components/pathItems/Target";
  test("admits a ref-only Path Item while retaining symbolic refs", () => {
    const paths = { "/alias": { $ref: ref } };
    expect(gate({ paths, components: { pathItems: { Target: {} } } })).toBe(
      "3.1.0",
    );
    expect(paths["/alias"]).toEqual({ $ref: ref });
  });

  test("rejects Path Item siblings in paths, webhooks, and components", () => {
    for (const fields of [
      { paths: { "/alias": { $ref: ref, parameters: [] } } },
      { webhooks: { event: { $ref: ref, description: "Synthetic sibling" } } },
      {
        components: { pathItems: { Alias: { $ref: ref, "x-sibling": null } } },
      },
    ])
      expect(() => gate(fields)).toThrowError(
        expect.objectContaining({ code: "UNSUPPORTED_PATH_ITEM_REF_SIBLINGS" }),
      );
  });

  test("does not mistake schema or Paths extension siblings for Path Items", () => {
    const schemas = {
      Base: { type: "string" },
      Alias: { $ref: "#/components/schemas/Base", minLength: 1 },
    };
    expect(
      gate({
        components: { schemas },
        paths: { "x-data": { ...schemas.Alias } },
      }),
    ).toBe("3.1.0");
  });
});
