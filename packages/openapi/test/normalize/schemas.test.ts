import { expect, it } from "vitest";
import { normalize } from "../../src/normalize/index.js";
import type { ResolvedInput } from "../../src/internal/contracts.js";
import { digest, localEdge, resolved } from "./sample.js";

const id = (pointer: string, document = "root", resource = "catalog-order") =>
  JSON.stringify([resource, document, pointer]);
const schemaBase = "/components/schemas";
const cat = `${schemaBase}/Cat`;
const dog = `${schemaBase}/Dog`;
const animal = `${schemaBase}/Animal`;

it("keeps schema position ID edges, annotations, boolean constraints, and all compositions", () => {
  const input = resolved(
    {
      openapi: "3.1.0",
      paths: {
        "/animals": {
          post: {
            requestBody: {
              content: {
                "application/json": { schema: { $ref: `#${animal}` } },
              },
            },
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": { schema: { $ref: `#${animal}` } },
                },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          Cat: { type: "object", properties: { kind: { const: "cat" } } },
          Dog: { type: "object", properties: { kind: { const: "dog" } } },
          Animal: {
            oneOf: [{ $ref: `#${dog}` }, { $ref: `#${cat}` }],
            anyOf: [true, false],
            allOf: [{ type: "object" }],
            discriminator: { propertyName: "kind", mapping: { c: `#${cat}` } },
            required: ["writeOnly", "readOnly"],
            properties: {
              writeOnly: { type: ["string", "null"], writeOnly: true },
              readOnly: { $ref: `#${cat}`, readOnly: true, maxProperties: 1 },
              tuple: {
                type: "array",
                prefixItems: [{ type: "string" }, false],
                items: false,
              },
              extra: {
                additionalProperties: {
                  type: "number",
                  exclusiveMinimum: 0,
                  multipleOf: 0.5,
                },
              },
              union: { enum: [{ z: 2, a: 1 }, null] },
            },
            additionalProperties: false,
          },
        },
      },
    },
    [
      localEdge(`${animal}/oneOf/0/$ref`, dog),
      localEdge(`${animal}/oneOf/1/$ref`, cat),
      localEdge(`${animal}/discriminator/mapping/c`, cat),
      localEdge(`${animal}/properties/readOnly/$ref`, cat),
      localEdge(
        "/paths/~1animals/post/requestBody/content/application~1json/schema/$ref",
        animal,
      ),
      localEdge(
        "/paths/~1animals/post/responses/200/content/application~1json/schema/$ref",
        animal,
      ),
    ],
  );
  const result = normalize(input);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  const { schemas, sources } = result.value.catalog;
  const root = schemas[id(animal)];
  expect(root).toMatchObject({
    oneOf: [id(`${animal}/oneOf/0`), id(`${animal}/oneOf/1`)],
    anyOf: [id(`${animal}/anyOf/0`), id(`${animal}/anyOf/1`)],
    allOf: [id(`${animal}/allOf/0`)],
    discriminator: {
      property: "kind",
      mapping: { Cat: id(cat), Dog: id(dog), c: id(cat) },
    },
    required: ["readOnly", "writeOnly"],
    additionalProperties: false,
  });
  expect(schemas[root.oneOf![0]].ref).toBe(id(dog));
  expect(root.anyOf?.map((edge) => schemas[edge].booleanSchema)).toEqual([
    true,
    false,
  ]);
  const fields = root.properties!;
  expect(schemas[fields.readOnly]).toMatchObject({
    ref: id(cat),
    readOnly: true,
    constraints: { maxProperties: 1 },
  });
  expect(schemas[fields.writeOnly]).toMatchObject({
    types: ["null", "string"],
    writeOnly: true,
  });
  expect(schemas[fields.extra].additionalProperties).toBe(
    id(`${animal}/properties/extra/additionalProperties`),
  );
  expect(
    schemas[id(`${animal}/properties/extra/additionalProperties`)].constraints,
  ).toEqual({ multipleOf: 0.5, exclusiveMinimum: 0 });
  expect(JSON.stringify(schemas[fields.union].enum)).toBe(
    '[{"a":1,"z":2},null]',
  );
  const tuple = schemas[fields.tuple];
  expect(tuple.prefixItems).toEqual([
    id(`${animal}/properties/tuple/prefixItems/0`),
    id(`${animal}/properties/tuple/prefixItems/1`),
  ]);
  expect(schemas[tuple.items!].booleanSchema).toBe(false);
  expect(tuple.unsupported).toEqual([`${animal}/properties/tuple/prefixItems`]);
  expect(result.diagnostics).toMatchObject([
    {
      code: "IR_UNSUPPORTED_KEYWORD",
      severity: "warning",
      schemaId: tuple.id,
      origin: { pointer: `${animal}/properties/tuple/prefixItems` },
    },
  ]);
  const op = Object.values(sources["catalog-order"].operations)[0];
  const request = schemas[op.request!.media[0].schema!];
  const response = schemas[op.responses[0].media[0].schema!];
  expect(request.id).not.toBe(response.id);
  expect([request.ref, response.ref]).toEqual([id(animal), id(animal)]);
});

it("qualifies escaped pointers by resource and document and keeps mutual recursion finite", () => {
  const local = `${schemaBase}/Local~0Name`;
  const external = "/$defs/A~1~0Record";
  const root = resolved({
    openapi: "3.1.0",
    components: {
      schemas: { "Local~Name": { $ref: "fixture.json#/$defs/A~1~0Record" } },
    },
  });
  const input: ResolvedInput = {
    ...root,
    documents: {
      ...root.documents,
      "models/fixture.json": {
        json: {
          $defs: {
            "A/~Record": {
              properties: {
                loop: { $ref: "catalog.json#/components/schemas/Local~0Name" },
              },
            },
          },
        },
        rawDigest: digest,
      },
    },
    refs: [
      {
        fromDocumentId: "root",
        fromPointer: `${local}/$ref`,
        toDocumentId: "models/fixture.json",
        toPointer: external,
      },
      {
        fromDocumentId: "models/fixture.json",
        fromPointer: `${external}/properties/loop/$ref`,
        toDocumentId: "root",
        toPointer: local,
      },
    ],
  };
  const result = normalize(input);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  expect(Object.keys(result.value.catalog.schemas)).toHaveLength(3);
  const ext = id(external, "models/fixture.json");
  const loop = id(`${external}/properties/loop`, "models/fixture.json");
  expect(result.value.catalog.schemas[id(local)].ref).toBe(ext);
  expect(result.value.catalog.schemas[ext].properties?.loop).toBe(loop);
  expect(result.value.catalog.schemas[loop].ref).toBe(id(local));
  const other = normalize({ ...input, resourceId: "other[]" });
  if (!other.ok) throw new Error(JSON.stringify(other.diagnostics));
  expect(other.value.catalog.schemas[id(local, "root", "other[]")].ref).toBe(
    id(external, "models/fixture.json", "other[]"),
  );
});

it("does not recurse down long chains or expand a back edge", () => {
  const names = Array.from({ length: 1500 }, (_, index) => `N${index}`);
  const target = (n: number) =>
    `${schemaBase}/${names[n % names.length]}` as const;
  const result = normalize(
    resolved(
      {
        openapi: "3.1.0",
        components: {
          schemas: Object.fromEntries(
            names.map((name, index) => [
              name,
              { $ref: `#${target(index + 1)}` },
            ]),
          ),
        },
      },
      names.map((_, index) =>
        localEdge(`${target(index)}/$ref`, target(index + 1)),
      ),
    ),
  );
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  expect(Object.keys(result.value.catalog.schemas)).toHaveLength(names.length);
  expect(result.value.catalog.schemas[id(target(1499))].ref).toBe(
    id(target(0)),
  );
});

it("does not infer missing refs from source strings or inherit prototypes during pointer lookup", () => {
  const root = resolved({
    openapi: "3.1.0",
    components: {
      schemas: { A: { $ref: "reference value never belongs in a message" } },
    },
  });
  for (const refs of [
    [],
    [localEdge(`${schemaBase}/A/$ref`, "/components/schemas/constructor")],
  ]) {
    const result = normalize({ ...root, refs });
    expect(result).toMatchObject({
      ok: false,
      diagnostics: [{ code: "REF_UNRESOLVED", severity: "error" }],
    });
    expect(JSON.stringify(result)).not.toContain(
      "reference value never belongs in a message",
    );
  }
  const ref = localEdge(`${schemaBase}/A/$ref`, `${schemaBase}/A`);
  expect(normalize({ ...root, refs: [ref, ref] })).toMatchObject({
    ok: false,
    diagnostics: [{ code: "IR_DUPLICATE_REFERENCE" }],
  });
  const escaped = normalize({
    ...root,
    refs: [localEdge(`${schemaBase}/A/$ref`, "/components/schemas/~2")],
  });
  expect(escaped).toMatchObject({
    ok: false,
    diagnostics: [{ code: "IR_INVALID_POINTER" }],
  });
});

it("diagnoses unsupported keywords on their schema and rejects an explicit discriminator target outside the branches", () => {
  const supported = resolved(
    {
      openapi: "3.1.0",
      components: {
        schemas: {
          Cat: {},
          Dog: {},
          Animal: {
            oneOf: [{ $ref: `#${cat}` }],
            unevaluatedProperties: false,
            discriminator: {
              propertyName: "kind",
              mapping: { synthetic: `#${dog}` },
            },
          },
        },
      },
    },
    [localEdge(`${animal}/oneOf/0/$ref`, cat)],
  );
  const result = normalize(supported);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  expect(result.value.catalog.schemas[id(animal)].unsupported).toEqual([
    `${animal}/discriminator/mapping/synthetic`,
    `${animal}/unevaluatedProperties`,
  ]);
  expect(result.diagnostics.map((diagnostic) => diagnostic.schemaId)).toEqual([
    id(animal),
    id(animal),
  ]);
  expect(
    normalize({
      ...supported,
      refs: [
        ...supported.refs,
        localEdge(`${animal}/discriminator/mapping/synthetic`, dog),
      ],
    }),
  ).toMatchObject({
    ok: false,
    diagnostics: expect.arrayContaining([
      expect.objectContaining({
        code: "IR_DISCRIMINATOR_TARGET",
        severity: "error",
      }),
    ]),
  });
});

it("does not infer implicit component names for inline discriminator branches", () => {
  const input = resolved(
    {
      openapi: "3.1.0",
      components: {
        schemas: {
          Cat: { type: "object" },
          Animal: {
            oneOf: [{ $ref: `#${cat}`, required: ["extra"] }],
            discriminator: {
              propertyName: "kind",
              mapping: { constrained: `#${cat}` },
            },
          },
        },
      },
    },
    [
      localEdge(`${animal}/oneOf/0/$ref`, cat),
      localEdge(`${animal}/discriminator/mapping/constrained`, cat),
    ],
  );
  const result = normalize(input);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  expect(
    result.value.catalog.schemas[id(animal)].discriminator?.mapping,
  ).toEqual({
    constrained: id(cat),
  });
  expect(result.value.catalog.schemas[id(animal)].unsupported).toEqual([
    `${animal}/discriminator/mapping/constrained`,
    `${animal}/oneOf/0`,
  ]);
});

it("preserves two explicitly mapped inline branches sharing a component reference", () => {
  const input = resolved(
    {
      openapi: "3.1.0",
      components: {
        schemas: {
          Cat: { type: "object" },
          Animal: {
            oneOf: [
              { $ref: `#${cat}`, required: ["name"] },
              { $ref: `#${cat}`, required: ["number"] },
            ],
            discriminator: {
              propertyName: "kind",
              mapping: { a: `#${animal}/oneOf/0`, b: `#${animal}/oneOf/1` },
            },
          },
        },
      },
    },
    [
      localEdge(`${animal}/oneOf/0/$ref`, cat),
      localEdge(`${animal}/oneOf/1/$ref`, cat),
      localEdge(`${animal}/discriminator/mapping/a`, `${animal}/oneOf/0`),
      localEdge(`${animal}/discriminator/mapping/b`, `${animal}/oneOf/1`),
    ],
  );
  const result = normalize(input);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  expect(
    result.value.catalog.schemas[id(animal)].discriminator?.mapping,
  ).toEqual({
    a: id(`${animal}/oneOf/0`),
    b: id(`${animal}/oneOf/1`),
  });
  expect(result.diagnostics).toEqual([]);
});

it("only applies dialect declarations at schema or OpenAPI document scope", () => {
  const base = `${schemaBase}/Fields`;
  const external = `${schemaBase}/External`;
  const root = resolved({
    openapi: "3.1.0",
    components: {
      schemas: {
        Fields: {
          type: "object",
          properties: {
            $schema: { type: "string" },
            array: { $ref: "other.json" },
          },
        },
      },
    },
  });
  const input: ResolvedInput = {
    ...root,
    documents: {
      ...root.documents,
      other: {
        rawDigest: digest,
        json: {
          openapi: "3.1.0",
          jsonSchemaDialect: "https://fixture.invalid/dialect",
          components: {
            schemas: {
              External: { items: [{ type: "number" }] },
            },
          },
        },
      },
    },
    refs: [
      {
        fromDocumentId: "root",
        fromPointer: `${base}/properties/array/$ref`,
        toDocumentId: "other",
        toPointer: external,
      },
    ],
  };
  const result = normalize(input);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  expect(
    result.value.catalog.schemas[id(`${base}/properties/$schema`)],
  ).toMatchObject({
    types: ["string"],
  });
  expect(
    result.value.catalog.schemas[id(external, "other")].unsupported,
  ).toEqual(["/jsonSchemaDialect"]);
  expect(result.diagnostics).toMatchObject([
    {
      code: "IR_UNSUPPORTED_KEYWORD",
      origin: { documentId: "other", pointer: "/jsonSchemaDialect" },
    },
  ]);
});

it("marks unsupported dialect nodes before interpreting their constraints", () => {
  const input = resolved({
    openapi: "3.1.0",
    jsonSchemaDialect: "https://fixture.invalid/custom-dialect",
    paths: {
      "/without-schema": {
        get: { responses: { "204": { description: "Empty" } } },
      },
    },
    components: {
      schemas: {
        Legacy: {
          $schema: "http://json-schema.org/draft-07/schema#",
          items: [{ type: "number" }],
        },
        Unspecified: { type: "null" },
        Known: {
          $schema: "https://spec.openapis.org/oas/3.1/dialect/base",
          items: { type: "string" },
        },
      },
    },
  });
  const result = normalize(input);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  const { schemas } = result.value.catalog;
  expect(schemas[id(`${schemaBase}/Legacy`)].unsupported).toEqual([
    `${schemaBase}/Legacy/$schema`,
  ]);
  expect(schemas[id(`${schemaBase}/Unspecified`)].unsupported).toEqual([
    "/jsonSchemaDialect",
  ]);
  expect(schemas[id(`${schemaBase}/Known/items`)]).toMatchObject({
    types: ["string"],
  });
  expect(result.diagnostics.map(({ code }) => code)).toEqual(
    Array(3).fill("IR_UNSUPPORTED_KEYWORD"),
  );
});

it("requires items for an OAS 3.0 array but not for an OAS 3.1 array", () => {
  const dialect = "3.0.3";
  const body = {
    paths: {
      "/items": {
        get: {
          responses: {
            "200": {
              description: "OK",
              content: { "application/json": { schema: { type: "array" } } },
            },
          },
        },
      },
    },
  };
  const pointer =
    "/paths/~1items/get/responses/200/content/application~1json/schema";
  expect(
    normalize(resolved({ ...body, openapi: dialect }, [], dialect)),
  ).toMatchObject({
    ok: false,
    diagnostics: [
      { code: "IR_INVALID_STRUCTURE", origin: { pointer: `${pointer}/items` } },
    ],
  });
  const modern = normalize(resolved({ ...body, openapi: "3.1.0" }));
  if (!modern.ok) throw new Error(JSON.stringify(modern.diagnostics));
  expect(modern.value.catalog.schemas[id(pointer)]).toMatchObject({
    types: ["array"],
  });
  expect(modern.diagnostics).toEqual([]);
});

it("translates nullable and exclusive numeric constraints only according to the original dialect", () => {
  const node = `${schemaBase}/A`;
  const input = resolved(
    {
      openapi: "3.0.3",
      paths: {},
      components: {
        schemas: {
          A: {
            type: "integer",
            nullable: true,
            minimum: 3,
            exclusiveMinimum: true,
            maximum: 8,
            exclusiveMaximum: false,
          },
          B: { nullable: true },
        },
      },
    },
    [],
    "3.0.3",
  );
  const result = normalize(input);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  expect(result.value.catalog.schemas[id(node)]).toMatchObject({
    types: ["integer", "null"],
    constraints: { exclusiveMinimum: 3, maximum: 8 },
  });
  expect(result.value.catalog.schemas[id(node)].constraints).not.toHaveProperty(
    "minimum",
  );
  expect(
    result.value.catalog.schemas[id(`${schemaBase}/B`)].unsupported,
  ).toEqual([`${schemaBase}/B/nullable`]);
  const conflict = resolved(
    {
      openapi: "3.0.3",
      paths: {},
      components: {
        schemas: {
          A: { $ref: `#${node}`, nullable: true },
        },
      },
    },
    [localEdge(`${node}/$ref`, node)],
    "3.0.3",
  );
  expect(normalize(conflict)).toMatchObject({
    ok: false,
    diagnostics: [{ code: "IR_REFERENCE_SIBLINGS" }],
  });
});
