import process from "node:process";
import { describe, test, expect } from "vitest";
import { admit } from "./oas30-controls/catalog.mjs";
const doc = (schemas = {}, extra = {}) => ({
  openapi: "3.0.4",
  info: { title: "Synthetic", version: "1" },
  paths: {},
  components: { schemas, ...extra },
});
const reference = (name) => ({ $ref: "#/components/schemas/" + name });
const scalar = { type: "string" };
const holder = {
  type: "object",
  properties: { "a/b~c": scalar, "%2F": scalar },
};
const id = (pointer) =>
  JSON.stringify(["items", "root", "/components/schemas/" + pointer]);
function refused(result, phase, code) {
  expect(result.ok).toBe(false);
  expect(result).not.toHaveProperty("value");
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({ phase, code, severity: "error" }),
  );
}
function mapping(count) {
  const mapping = Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      i,
      i % 2 ? "A" : "#/components/schemas/A",
    ]),
  );
  return doc({
    A: scalar,
    B: {
      oneOf: [reference("A")],
      discriminator: { propertyName: "kind", mapping },
    },
  });
}
function chain(n) {
  const responses = { R0: { description: "end" } };
  for (let i = 1; i <= n; i++)
    responses["R" + i] = { $ref: "#/components/responses/R" + (i - 1) };
  return doc({}, { responses });
}
function pointerWork(extra) {
  const name = "A".repeat(10000);
  const prefix = "/components/schemas/" + name;
  const d = prefix + "/discriminator",
    m = d + "/mapping";
  const used =
    [
      "/paths",
      "/components",
      "/components/schemas",
      prefix,
      d,
      m,
      "/components/schemas/T",
    ].join("").length +
    830 * (m + "/0000").length;
  const mapping = Object.fromEntries(
    Array.from({ length: 830 }, (_, i) => [
      String(i).padStart(4, "0"),
      i % 2 ? "T" : "#/components/schemas/T",
    ]),
  );
  mapping[
    "/~😀" + "x".repeat(8388608 + extra - used - (m + "/~1~0😀").length)
  ] = "T";
  return doc({
    [name]: { discriminator: { propertyName: "kind", mapping } },
    T: scalar,
  });
}
describe.runIf(process.platform === "darwin")("admitted root graph", () => {
  test.each(["json", "yaml"])(
    "canonical original edge provenance and single decoding: %s",
    async (format) => {
      const original = doc({
        T: holder,
        U: reference("T/properties/a%7E1b~0c"),
        V: reference("T/properties/%252F"),
        N: { type: "string", not: reference("T") },
        M: { type: "string", not: scalar },
      });
      const result = await admit(original, format);
      expect(result.ok).toBe(true);
      const { resolved, catalog, notEdges } = result.value;
      expect(resolved.documents.root.json).toEqual(original);
      expect(
        Object.isFrozen(resolved.documents.root.json.components.schemas.U),
      ).toBe(true);
      expect(Object.isFrozen(catalog.schemas[id("U")])).toBe(true);
      expect(resolved.refs).toEqual(
        [
          ["N/not", "T"],
          ["U", "T/properties/a~1b~0c"],
          ["V", "T/properties/%2F"],
        ].map(([a, b]) => ({
          fromDocumentId: "root",
          fromPointer: "/components/schemas/" + a + "/$ref",
          toDocumentId: "root",
          toPointer: "/components/schemas/" + b,
        })),
      );
      expect(notEdges).toEqual(
        ["M", "N"].map((name) => ({ from: id(name), to: id(name + "/not") })),
      );
      expect(catalog.schemas[id("U")].ref).toBe(id("T/properties/a~1b~0c"));
    },
  );
  test.each([
    ["missing", doc({ T: reference("Missing") }), "resolve", "REF_UNRESOLVED"],
    [
      "wrong kind",
      doc({ T: { $ref: "#/paths" } }),
      "resolve",
      "REF_TARGET_TYPE",
    ],
    [
      "malformed",
      doc({ T: reference("T~2") }),
      "parse",
      "OAS_ORIGINAL_INVALID",
    ],
    ["anchor", doc({ T: { $ref: "#T" } }), "parse", "OAS_ORIGINAL_INVALID"],
    [
      "file",
      doc({ T: { $ref: "other.json#/T" } }),
      "parse",
      "OAS_ORIGINAL_INVALID",
    ],
    [
      "URL",
      doc({ T: { $ref: "https://example.invalid/" } }),
      "parse",
      "OAS_ORIGINAL_INVALID",
    ],
    [
      "sibling",
      doc({ T: { ...reference("T"), description: "bad" } }),
      "parse",
      "OAS_ORIGINAL_INVALID",
    ],
    [
      "cycle",
      doc(
        {},
        {
          responses: {
            A: { $ref: "#/components/responses/B" },
            B: { $ref: "#/components/responses/A" },
          },
        },
      ),
      "resolve",
      "REF_CYCLE",
    ],
    [
      "missing named mapping",
      doc({
        A: {
          discriminator: { propertyName: "kind", mapping: { a: "Missing" } },
        },
      }),
      "resolve",
      "REF_UNRESOLVED",
    ],
    [
      "inactive example reference",
      doc({}, { examples: { X: { $ref: "#/components/examples/Y" } } }),
      "resolve",
      "REF_UNSUPPORTED",
    ],
  ])("%s fails globally", async (_, document, phase, code) => {
    for (const format of ["json", "yaml"])
      refused(await admit(document, format), phase, code);
  });
  test("guarded and unguarded cycles remain symbolic", async () => {
    const result = await admit(
      doc({
        A: reference("B"),
        B: reference("A"),
        C: { type: "array", items: reference("C") },
        D: { type: "object", properties: { next: reference("D") } },
      }),
    );
    const { schemas } = result.value.catalog;
    for (const n of ["A", "B"])
      expect(schemas[id(n)].unsupported).toContain(
        "/components/schemas/" + n + "/$ref",
      );
    for (const n of ["C", "D"])
      expect(schemas[id(n)].unsupported).toBeUndefined();
    expect(schemas[id("C/items")].ref).toBe(id("C"));
    expect(schemas[id("D/properties/next")].ref).toBe(id("D"));
  });
  test("64 non-schema hops", async () => {
    expect((await admit(chain(64))).value.resolved.refs).toHaveLength(64);
    refused(await admit(chain(65)), "resolve", "REF_LIMIT");
  });
  test("one aggregate budget for mappings and ordinary refs", async () => {
    const result = await admit(mapping(9999));
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.value.resolved.refs).toHaveLength(10000);
    expect(
      result.value.resolved.documents.root.json.components.schemas.B
        .discriminator.mapping[1],
    ).toBe("A");
    refused(await admit(mapping(10000)), "parse", "OAS_ORIGINAL_INVALID");
  }, 30000);
  test("escaped mapping prefixes at 8 Mi UTF-16 and one over", async () => {
    expect((await admit(pointerWork(0))).value.resolved.refs).toHaveLength(831);
    refused(await admit(pointerWork(1)), "parse", "OAS_ORIGINAL_INVALID");
  }, 30000);
  test("no partial catalog when findings exceed the cap", async () => {
    const input = (n) =>
      doc(
        Object.fromEntries(
          Array.from({ length: n }, (_, i) => [
            "S" + i,
            { type: "string", format: "unknown" },
          ]),
        ),
      );
    const at = await admit(input(256));
    expect(at.ok).toBe(true);
    expect(at.diagnostics).toHaveLength(256);
    refused(await admit(input(257)), "normalize", "IR_LIMIT");
  });
});
