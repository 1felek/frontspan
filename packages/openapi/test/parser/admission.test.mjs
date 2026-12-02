import { Buffer } from "node:buffer";
import { describe, expect, test, vi } from "vitest";
import { Budget, decode, limits } from "./admission.mjs";

// Model the public JS-YAML API without loading any candidate in the workspace tests.
function decodeMap(value, budget) {
  return decode(Buffer.from("synthetic"), "yaml", {
    yaml: {
      CORE_SCHEMA: { withTags: () => ({}) },
      realMapTag: {},
      load: () => value,
    },
    budget,
  });
}

describe("typed YAML mapping admission", () => {
  test("loads once with realMapTag and preserves strings, signed zero and reference data", () => {
    const realMapTag = {};
    const schema = {};
    const withTags = vi.fn(() => schema);
    const parseJson = vi.fn();
    const load = vi.fn(
      () =>
        new Map([
          ["200", [new Map([["$ref", "#/target"]]), -0]],
          ["target", new Map([["toString", false]])],
        ]),
    );
    const { value, references } = decode(Buffer.from("synthetic"), "yaml", {
      yaml: { CORE_SCHEMA: { withTags }, realMapTag, load },
      parseJson,
    });
    expect(withTags).toHaveBeenCalledExactlyOnceWith(realMapTag);
    expect(load).toHaveBeenCalledExactlyOnceWith("synthetic", {
      schema,
      json: false,
      maxDepth: limits.depth,
      maxAliases: 0,
      maxTotalMergeKeys: 0,
    });
    expect(parseJson).not.toHaveBeenCalled();
    expect(Object.getPrototypeOf(value)).toBeNull();
    expect(Object.getPrototypeOf(value["200"][0])).toBeNull();
    expect(value.target.toString).toBe(false);
    expect(Object.is(value["200"][1], -0)).toBe(true);
    expect(references).toEqual(new Map([["/200/0", "#/target"]]));
  });

  test("rejects typed keys without coercing them or accepting an object-loader result", () => {
    const toString = vi.fn(() => "200");
    for (const key of [200, true, null, [], new Map(), { toString }]) {
      expect(() =>
        decodeMap(
          new Map([
            ["200", true],
            [key, false],
          ]),
        ),
      ).toThrowError(expect.objectContaining({ code: "YAML_NON_STRING_KEY" }));
    }
    expect(toString).not.toHaveBeenCalled();
    expect(() => decodeMap({ 200: true })).toThrowError(
      expect.objectContaining({ code: "NON_JSON_VALUE" }),
    );
  });

  test("enforces the remaining aggregate node budget without double counting YAML", () => {
    const budget = new Budget();
    budget.inspect(Array(limits.nodes - 3).fill(null));
    decodeMap(new Map([["field", null]]), budget);
    expect(budget.nodes).toBe(limits.nodes);
    expect(() => decodeMap(false, budget)).toThrowError(
      expect.objectContaining({ code: "NODES" }),
    );
  });

  test("bounds conversion depth even before inspecting the resulting record", () => {
    let value = null;
    for (let i = 0; i < limits.depth; i++)
      value = i % 2 ? [value] : new Map([["nested", value]]);
    decodeMap(value);
    expect(() => decodeMap(new Map([["nested", value]]))).toThrowError(
      expect.objectContaining({ code: "DEPTH" }),
    );
  });
});
