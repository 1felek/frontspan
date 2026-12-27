import { Buffer } from "node:buffer";
import process from "node:process";
import { expect, test } from "vitest";
import { validForms } from "../preflight/oas30/forms.mjs";
import { createValidator } from "../preflight/oas30/validator.mjs";

const local = { $ref: "#/missing" };
const external = { $ref: "other.json" };
const sibling = { ...local, "x-note": true };
const document = (components) => ({
  openapi: "3.0.4",
  info: { title: "Synthetic", version: "1" },
  paths: {},
  components,
});
function mapped(count, values, name = "A", ordinary = false) {
  const mapping = {};
  for (let i = 0; i < count; i++)
    mapping[String(i).padStart(4, "0")] = values[i % values.length];
  const schemas = {
    [name]: { discriminator: { propertyName: "kind", mapping } },
  };
  if (ordinary) schemas.B = local;
  return document({ schemas });
}

const cases = [
  ["named", ["Missing"], false],
  ["fragment", ["#/missing"], false],
  ["mixed", ["Missing", "#/missing"], false],
  ["mixed with ordinary reference", ["Missing", "#/missing"], true],
];

test.each(cases)("shared 10,000 edge ceiling: %s", (_, values, ordinary) => {
  const count = ordinary ? 9999 : 10000;
  expect(validForms(mapped(count, values, "A", ordinary))).toBe(true);
  expect(validForms(mapped(count + 1, values, "A", ordinary))).toBe(false);
});

function pointerBoundary(values, ordinary, extra) {
  const name = "A".repeat(10000);
  const doc = mapped(830, values, name, ordinary);
  const base = "/components/schemas/" + name;
  const discriminator = base + "/discriminator";
  const prefix = discriminator + "/mapping";
  const fixed = [
    "/paths",
    "/components",
    "/components/schemas",
    base,
    discriminator,
    prefix,
  ];
  if (ordinary)
    fixed.push("/components/schemas/B", "/components/schemas/B/$ref");
  const used = fixed.join("").length + 830 * (prefix + "/0000").length;
  const key =
    "/~😀" + "a".repeat(8388608 + extra - used - (prefix + "/~1~0😀").length);
  const { mapping } = doc.components.schemas[name].discriminator;
  mapping[key] = values[0];
  return doc;
}

test.each(cases)(
  "expanded UTF-16 pointer ceiling: %s",
  (_, values, ordinary) => {
    expect(validForms(mapped(900, values, "A".repeat(10000), ordinary))).toBe(
      false,
    );
    expect(validForms(pointerBoundary(values, ordinary, 0))).toBe(true);
    expect(validForms(pointerBoundary(values, ordinary, 1))).toBe(false);
  },
);

const callback = (value) => document({ callbacks: { Notify: value } });
const nested = (value) =>
  callback({
    $ref: {
      post: {
        responses: { 200: { description: "ok" } },
        callbacks: { next: value },
      },
    },
  });
const controls = [
  ["Callback map", callback({ $ref: {} }), true],
  [
    "nested Path Item with siblings",
    nested({
      $ref: { ...local, summary: "item", "x-data": external },
      other: {},
    }),
    true,
  ],
  ["nested external Path Item", nested({ $ref: external }), false],
  [
    "nested parameter sibling",
    nested({ $ref: { parameters: [sibling] } }),
    false,
  ],
  [
    "opaque example",
    nested({
      $ref: {
        parameters: [{ name: "q", in: "query", schema: {}, example: external }],
      },
    }),
    true,
  ],
  ["named and fragment", mapped(2, ["Missing", "#/missing"]), true],
  ["external mapping", mapped(1, ["other.json#/missing"]), false],
  ["named edge limit", mapped(10000, ["Missing"]), true],
  ["named overflow", mapped(10001, ["Missing"]), false],
  ["mixed edge limit", mapped(9999, ["Missing", "#/missing"], "A", true), true],
  [
    "mixed edge overflow",
    mapped(10000, ["Missing", "#/missing"], "A", true),
    false,
  ],
  ["pointer limit", pointerBoundary(["Missing", "#/missing"], true, 0), true],
  [
    "pointer overflow",
    pointerBoundary(["Missing", "#/missing"], true, 1),
    false,
  ],
  ["expanded overflow", mapped(900, ["#/missing"], "A".repeat(10000)), false],
];
for (const wrap of [callback, nested]) {
  controls.push(
    [wrap.name + " reference", wrap(local), true],
    [wrap.name + " sibling", wrap(sibling), false],
    [wrap.name + " external", wrap(external), false],
  );
}

test.runIf(process.platform === "darwin").each(["json", "yaml"])(
  "isolated mapping and Callback controls: %s",
  (format) => {
    const validate = createValidator();
    for (const [label, doc, expected] of controls) {
      const text =
        format === "json"
          ? JSON.stringify(doc)
          : 'openapi: 3.0.4\ninfo: {title: Synthetic, version: "1"}\npaths: {}\ncomponents: ' +
            JSON.stringify(doc.components) +
            "\n";
      expect(validate({ format, bytes: Buffer.from(text) }), label).toBe(
        expected,
      );
    }
  },
  60000,
);
