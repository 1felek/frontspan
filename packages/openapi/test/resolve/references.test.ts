import { expect, test, vi } from "vitest";
import type { Json, ResolvedDocument } from "../../src/internal/contracts.js";
import { ResolutionError, resolveGraph } from "../../src/resolve/references.js";

type Input = Parameters<typeof resolveGraph>[0];
type Load = Parameters<typeof resolveGraph>[1];
const doc = (json: Json, digest = "fixture"): ResolvedDocument => ({
  json,
  rawDigest: `sha256:${digest}`,
});
const input = (json: Json, overrides: Partial<Input> = {}): Input => ({
  resourceId: "catalog",
  dialect: "3.1.2",
  rootDocumentId: "root.json",
  root: doc(json),
  limits: { refs: 10_000, nonSchemaHops: 64 },
  ...overrides,
});
const withRef = (ref: Json) =>
  input({
    openapi: "3.1.2",
    components: { schemas: { Start: { $ref: ref } } },
  });
const noLoad: Load = () => {
  throw new Error("unexpected loader call");
};
const expectCode = (run: () => unknown, code: ResolutionError["code"]) => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ResolutionError);
    expect(error).toHaveProperty("code", code);
    return;
  }
  expect.fail(`Expected ${code}`);
};

test("canonicalizes RFC 6901 tokens, decodes fragments once, and follows own members", () => {
  const properties = {
    "": { type: "string" },
    "a/b~c": { type: "integer" },
    "~1": { type: "string" },
    "%2F": { type: "string" },
    "hash# here": false,
    ["__proto__"]: { type: "integer" },
  } as const;
  const root = input({
    components: {
      schemas: {
        Base: { properties, allOf: [{ type: "object" }] },
        EmptyKey: { $ref: "#/components/schemas/Base/properties/" },
        Escaped: { $ref: "#%2Fcomponents/schemas/Base/properties/a~1b%7E0c" },
        Tilde: { $ref: "#/components/schemas/Base/properties/~01" },
        OneDecode: { $ref: "#/components/schemas/Base/properties/%252F" },
        Hash: { $ref: "#/components/schemas/Base/properties/hash%23%20here" },
        Proto: { $ref: "#/components/schemas/Base/properties/__proto__" },
        Array: { $ref: "#/components/schemas/Base/allOf/0" },
      },
    },
  });
  expect(
    resolveGraph(root, noLoad).refs.map(({ fromPointer, toPointer }) => [
      fromPointer.split("/")[3],
      toPointer,
    ]),
  ).toEqual([
    ["Array", "/components/schemas/Base/allOf/0"],
    ["EmptyKey", "/components/schemas/Base/properties/"],
    ["Escaped", "/components/schemas/Base/properties/a~1b~0c"],
    ["Hash", "/components/schemas/Base/properties/hash# here"],
    ["OneDecode", "/components/schemas/Base/properties/%2F"],
    ["Proto", "/components/schemas/Base/properties/__proto__"],
    ["Tilde", "/components/schemas/Base/properties/~01"],
  ]);
});

test.each([
  "00",
  "01",
  "-",
  "-1",
  "+0",
  "0.0",
  "1",
  "99999999999999999999",
  "length",
])("rejects a nonexistent or noncanonical array index %s", (index) => {
  const root = input({
    components: {
      schemas: {
        Base: { allOf: [{ type: "string" }, { type: "integer" }].slice(0, 1) },
        Start: { $ref: `#/components/schemas/Base/allOf/${index}` },
      },
    },
  });
  expectCode(() => resolveGraph(root, noLoad), "REF_UNRESOLVED");
});

test.each(["__proto__", "constructor", "toString", "missing"])(
  "does not follow an absent own key %s",
  (key) => {
    expectCode(
      () => resolveGraph(withRef(`#/components/schemas/${key}`), noLoad),
      "REF_UNRESOLVED",
    );
  },
);

test("leaves frozen schema recursion and discriminator values symbolic across documents", () => {
  const leaf = Object.freeze({
    type: "object",
    properties: Object.freeze({
      parent: Object.freeze({ $ref: "root.json#/components/schemas/Root" }),
    }),
  });
  const external = Object.freeze(
    doc(Object.freeze({ $defs: Object.freeze({ Leaf: leaf }) }), "leaf"),
  );
  const root = Object.freeze(
    doc(
      Object.freeze({
        components: Object.freeze({
          schemas: Object.freeze({
            Root: Object.freeze({
              $ref: "./model%20file.json#/$defs/Leaf",
              properties: Object.freeze({
                next: Object.freeze({ $ref: "#/components/schemas/Root" }),
              }),
              discriminator: Object.freeze({
                propertyName: "kind",
                mapping: Object.freeze({
                  "x/y": "./model%20file.json#/$defs/Leaf",
                }),
              }),
            }),
          }),
        }),
      }),
      "root",
    ),
  );
  const load = vi.fn<Load>((from, path) => {
    if (from === "root.json" && path === "./model file.json")
      return { documentId: "leaf.json", document: external };
    if (from === "leaf.json" && path === "root.json")
      return { documentId: "root.json", document: root };
    throw new Error("ungranted fixture path");
  });
  const graph = resolveGraph(
    input(null, { root, limits: { refs: 4, nonSchemaHops: 0 } }),
    load,
  );
  expect(load.mock.calls).toEqual([
    ["root.json", "./model file.json"],
    ["leaf.json", "root.json"],
  ]);
  expect(graph.documents["root.json"]).toBe(root);
  expect(graph.documents["leaf.json"]).toBe(external);
  expect(graph.resourceId).toBe("catalog");
  expect(graph.dialect).toBe("3.1.2");
  expect(graph.rootDocumentId).toBe("root.json");
  expect(graph.refs).toEqual([
    {
      fromDocumentId: "leaf.json",
      fromPointer: "/$defs/Leaf/properties/parent/$ref",
      toDocumentId: "root.json",
      toPointer: "/components/schemas/Root",
    },
    {
      fromDocumentId: "root.json",
      fromPointer: "/components/schemas/Root/$ref",
      toDocumentId: "leaf.json",
      toPointer: "/$defs/Leaf",
    },
    {
      fromDocumentId: "root.json",
      fromPointer: "/components/schemas/Root/discriminator/mapping/x~1y",
      toDocumentId: "leaf.json",
      toPointer: "/$defs/Leaf",
    },
    {
      fromDocumentId: "root.json",
      fromPointer: "/components/schemas/Root/properties/next/$ref",
      toDocumentId: "root.json",
      toPointer: "/components/schemas/Root",
    },
  ]);
});

test.each(["#", ""])(
  "resolves an empty pointer to a standalone Schema root (%j)",
  (fragment) => {
    const model = doc({
      type: "object",
      properties: { self: { $ref: fragment } },
    });
    const graph = resolveGraph(withRef("model.json"), () => ({
      documentId: "model.json",
      document: model,
    }));
    expect(graph.refs.map((edge) => edge.toPointer)).toEqual(["", ""]);
  },
);

test("uses typed OpenAPI 3.1 slots and keeps non-schema alias edges direct", () => {
  const make = (ref: string) => ({ $ref: `#/components/${ref}` });
  const graph = resolveGraph(
    input(
      {
        paths: { "/alias": make("pathItems/One") },
        components: {
          pathItems: {
            One: make("pathItems/Two"),
            Two: {
              parameters: [make("parameters/Filter")],
              post: {
                requestBody: make("requestBodies/Body"),
                responses: { "200": make("responses/Ok") },
              },
            },
          },
          parameters: {
            Filter: {
              name: "filter",
              in: "query",
              schema: make("schemas/Text"),
            },
          },
          requestBodies: {
            Body: {
              content: { "application/json": { schema: make("schemas/Text") } },
            },
          },
          responses: {
            Ok: {
              description: "ok",
              headers: { "X-Result": make("headers/Result") },
            },
          },
          headers: { Result: { schema: make("schemas/Text") } },
          securitySchemes: {
            Alias: make("securitySchemes/Bearer"),
            Bearer: { type: "http", scheme: "bearer" },
          },
          schemas: { Text: { type: "string" } },
        },
      },
      { limits: { refs: 10, nonSchemaHops: 2 } },
    ),
    noLoad,
  );
  expect(
    graph.refs.map(({ fromPointer, toPointer }) => [fromPointer, toPointer]),
  ).toEqual([
    ["/components/headers/Result/schema/$ref", "/components/schemas/Text"],
    ["/components/parameters/Filter/schema/$ref", "/components/schemas/Text"],
    ["/components/pathItems/One/$ref", "/components/pathItems/Two"],
    [
      "/components/pathItems/Two/parameters/0/$ref",
      "/components/parameters/Filter",
    ],
    [
      "/components/pathItems/Two/post/requestBody/$ref",
      "/components/requestBodies/Body",
    ],
    [
      "/components/pathItems/Two/post/responses/200/$ref",
      "/components/responses/Ok",
    ],
    [
      "/components/requestBodies/Body/content/application~1json/schema/$ref",
      "/components/schemas/Text",
    ],
    [
      "/components/responses/Ok/headers/X-Result/$ref",
      "/components/headers/Result",
    ],
    [
      "/components/securitySchemes/Alias/$ref",
      "/components/securitySchemes/Bearer",
    ],
    ["/paths/~1alias/$ref", "/components/pathItems/One"],
  ]);
});

test("indexes original Swagger 2.0 positions and OpenAPI 3.0 schema positions", () => {
  const swagger = input(
    {
      swagger: "2.0",
      paths: {
        "/items": {
          post: {
            parameters: [{ $ref: "#/parameters/Body" }],
            responses: { "200": { $ref: "#/responses/Ok" } },
          },
        },
      },
      parameters: {
        Body: {
          name: "body",
          in: "body",
          schema: { $ref: "#/definitions/Item" },
        },
      },
      responses: {
        Ok: { description: "ok", schema: { $ref: "#/definitions/Item" } },
      },
      definitions: { Item: { type: "string" } },
    },
    { dialect: "2.0" },
  );
  expect(
    resolveGraph(swagger, noLoad).refs.map((edge) => edge.toPointer),
  ).toEqual([
    "/definitions/Item",
    "/parameters/Body",
    "/responses/Ok",
    "/definitions/Item",
  ]);
  const oas30 = input(
    {
      components: {
        schemas: {
          Choice: {
            oneOf: [{ $ref: "#/components/schemas/Text" }],
            discriminator: {
              propertyName: "kind",
              mapping: { text: "#/components/schemas/Text" },
            },
          },
          Text: { type: "string" },
        },
      },
    },
    { dialect: "3.0.4" },
  );
  expect(
    resolveGraph(oas30, noLoad).refs.map((edge) => edge.fromPointer),
  ).toEqual([
    "/components/schemas/Choice/discriminator/mapping/text",
    "/components/schemas/Choice/oneOf/0/$ref",
  ]);
});

test("allows 3.1 Reference Object annotations but rejects ambiguous Path Item and older reference siblings", () => {
  const responses = {
    Alias: { $ref: "#/components/responses/Ok", description: "annotation" },
    Ok: { description: "ok" },
  };
  expect(
    resolveGraph(input({ components: { responses } }), noLoad).refs,
  ).toHaveLength(1);
  expectCode(
    () =>
      resolveGraph(
        input({ components: { responses } }, { dialect: "3.0.4" }),
        noLoad,
      ),
    "REF_UNSUPPORTED",
  );
  expectCode(
    () =>
      resolveGraph(
        input(
          {
            components: {
              schemas: {
                Alias: { $ref: "#/components/schemas/B", type: "string" },
                B: {},
              },
            },
          },
          { dialect: "3.0.4" },
        ),
        noLoad,
      ),
    "REF_UNSUPPORTED",
  );
  expectCode(
    () =>
      resolveGraph(
        input({ paths: { "/x": { $ref: "#/paths/~1y", get: {} }, "/y": {} } }),
        noLoad,
      ),
    "REF_UNSUPPORTED",
  );
});

test("rejects identity cycles and counts hops to the concrete terminal across documents", () => {
  const root = input({
    components: {
      responses: { A: { $ref: "other.json#/components/responses/B" } },
    },
  });
  const target =
    (ref: string): Load =>
    () => ({
      documentId: "other.json",
      document: doc({
        openapi: "3.1.3",
        components: {
          responses: { B: { $ref: ref }, C: { description: "terminal" } },
        },
      }),
    });
  const cycle = target("root.json#/components/responses/A");
  expectCode(
    () =>
      resolveGraph(root, (from, path) =>
        from === "other.json" && path === "root.json"
          ? { documentId: root.rootDocumentId, document: root.root }
          : cycle(from, path),
      ),
    "REF_CYCLE",
  );
  const chain = target("#/components/responses/C");
  expectCode(
    () =>
      resolveGraph({ ...root, limits: { refs: 2, nonSchemaHops: 1 } }, chain),
    "REF_LIMIT",
  );
  expect(
    resolveGraph({ ...root, limits: { refs: 2, nonSchemaHops: 2 } }, chain)
      .refs,
  ).toHaveLength(2);
  const self = input({
    components: { parameters: { A: { $ref: "#/components/parameters/A" } } },
  });
  expectCode(() => resolveGraph(self, noLoad), "REF_CYCLE");
});

test("does not trust a structurally similar object in the wrong known position", () => {
  const root = input({
    components: {
      schemas: { Schema: { $ref: "#/components/responses/Ok" } },
      responses: { Ok: { description: "ok" } },
    },
  });
  expectCode(() => resolveGraph(root, noLoad), "REF_TARGET_TYPE");
  const example = input({
    components: {
      schemas: {
        Alias: { $ref: "#/components/schemas/B/example" },
        B: { example: { type: "object" } },
      },
    },
  });
  expectCode(() => resolveGraph(example, noLoad), "REF_TARGET_TYPE");
  expectCode(() => resolveGraph(withRef("#"), noLoad), "REF_TARGET_TYPE");
  const oldBool = input(
    {
      components: {
        schemas: {
          Alias: { $ref: "#/components/schemas/B/additionalProperties" },
          B: { additionalProperties: false },
        },
      },
    },
    { dialect: "3.0.4" },
  );
  expectCode(() => resolveGraph(oldBool, noLoad), "REF_TARGET_TYPE");
});

test.each([
  ["schemas", { type: "object" }],
  ["pathItems", { get: { responses: {} } }],
  ["parameters", { name: "q", in: "query", schema: { type: "string" } }],
  ["responses", { description: "ok", headers: {}, content: {} }],
  [
    "requestBodies",
    {
      description: "body",
      required: true,
      content: { "application/json": {}, "text/plain": {} },
    },
  ],
  ["headers", { required: true, schema: { type: "string" } }],
  ["securitySchemes", { type: "apiKey", in: "header", name: "key" }],
] as const)(
  "admits a distinguishable standalone %s only in its typed context",
  (bucket, terminal) => {
    const make = (slot: string) =>
      input({ components: { [slot]: { Alias: { $ref: "target.json" } } } });
    const load: Load = () => ({
      documentId: "target.json",
      document: doc(terminal),
    });
    expect(resolveGraph(make(bucket), load).refs[0].toPointer).toBe("");
    expectCode(
      () =>
        resolveGraph(
          make(bucket === "schemas" ? "responses" : "schemas"),
          load,
        ),
      "REF_TARGET_TYPE",
    );
  },
);

function standaloneSchemaInput(dialect: Input["dialect"]) {
  return dialect === "2.0"
    ? input(
        { swagger: dialect, definitions: { Start: { $ref: "target.json" } } },
        { dialect },
      )
    : input(
        {
          openapi: dialect,
          components: { schemas: { Start: { $ref: "target.json" } } },
        },
        { dialect },
      );
}

test.each([
  ["2.0", "null"],
  ["2.0", ["string", "integer"]],
  ["3.0.4", "null"],
  ["3.0.4", ["string", "null"]],
  ["3.0.4", "file"],
  ["3.1.2", "file"],
  ["3.1.2", ["string", "file"]],
  ["3.1.2", ["null", "null"]],
  ["3.1.2", []],
  ["3.1.2", null],
  ["3.1.2", "invented"],
] as const)(
  "rejects incompatible standalone type in %s: %j, with or without schema evidence",
  (dialect, type) => {
    for (const document of [doc({ type }), doc({ type, properties: {} })]) {
      const load: Load = () => ({ documentId: "target.json", document });
      expectCode(
        () => resolveGraph(standaloneSchemaInput(dialect), load),
        "REF_TARGET_TYPE",
      );
    }
  },
);

test.each([["null"], [["string", "null"]]] as const)(
  "accepts compatible OAS 3.1 standalone type %j",
  (type) => {
    const graph = resolveGraph(standaloneSchemaInput("3.1.2"), () => ({
      documentId: "target.json",
      document: doc({ type }),
    }));
    expect(graph.refs[0].toPointer).toBe("");
  },
);

test("accepts Swagger file schema targets only from direct response schemas, including cached loads", () => {
  const responses = {
    External: { description: "file", schema: { $ref: "target.json" } },
    Inline: { description: "file", schema: { type: "file" } },
    Local: {
      description: "file",
      schema: { $ref: "#/responses/Inline/schema" },
    },
  };
  const load = vi.fn<Load>(() => ({
    documentId: "target.json",
    document: doc({ type: "file" }),
  }));
  const root = input({ swagger: "2.0", responses }, { dialect: "2.0" });
  const graph = resolveGraph(root, load);
  expect(graph.refs.map((edge) => edge.toPointer)).toEqual([
    "",
    "/responses/Inline/schema",
  ]);
  expectCode(
    () => resolveGraph(standaloneSchemaInput("2.0"), load),
    "REF_TARGET_TYPE",
  );

  load.mockClear();
  const mixed = input(
    {
      swagger: "2.0",
      responses,
      definitions: {
        Bad: {
          properties: {
            nested: { properties: { download: { $ref: "target.json" } } },
          },
        },
      },
    },
    { dialect: "2.0" },
  );
  expectCode(() => resolveGraph(mixed, load), "REF_TARGET_TYPE");
  expect(load.mock.calls).toEqual([["root.json", "target.json"]]);
});

test.each([
  {},
  { $ref: "secret.json" },
  { description: "ambiguous", content: {} },
  { arbitrary: { type: "string" } },
])(
  "rejects untyped standalone targets instead of searching them: %j",
  (json) => {
    const load = vi.fn<Load>(() => ({
      documentId: "target.json",
      document: doc(json as Json),
    }));
    expectCode(
      () => resolveGraph(withRef("target.json"), load),
      "REF_TARGET_TYPE",
    );
    expect(load.mock.calls).toEqual([["root.json", "target.json"]]);
  },
);

test("ignores ref-shaped authored data in annotations, examples and extensions", () => {
  const data = {
    $ref: "https://unused.invalid",
    $id: "remote",
    $dynamicRef: "#anchor",
  };
  const load = vi.fn<Load>(noLoad);
  const graph = resolveGraph(
    input({
      info: { description: "literal $ref", "x-doc": data },
      paths: {
        "x-extension": data,
        "/test": {
          get: {
            responses: {
              "x-info": data,
              "200": {
                description: "body",
                content: {
                  "application/json": {
                    example: data,
                    examples: { Literal: { value: data } },
                  },
                },
              },
            },
          },
        },
      },
      components: {
        examples: { Meta: { value: data } },
        schemas: {
          Node: {
            default: data,
            examples: [data],
            const: data,
            enum: [data],
            "x-example": data,
            properties: {
              $id: { type: "string" },
              $ref: { type: "number" },
              "x-real": { $ref: "#/components/schemas/Text" },
            },
          },
          Text: { type: "string" },
        },
      },
    }),
    load,
  );
  expect(graph.refs.map((edge) => edge.fromPointer)).toEqual([
    "/components/schemas/Node/properties/x-real/$ref",
  ]);
  expect(load).not.toHaveBeenCalled();
});

test.each([
  "https://user:secret@host.invalid/a.json",
  "file:opaque",
  "C:/file.json",
  "C%3a/file.json",
  "/file.json",
  "//server/file.json",
  "\\server\\file.json",
  "x%5Cy.json",
  "x%2fy.json",
  "x.json?query",
  "x%3Fy.json",
  "x%23y.json",
  "%2e/a.json",
  ".%2E/a.json",
  "a/%252e%252e/file.json",
  "x%00.json",
  "x%7F.json",
  "x%FF.json",
  "x%.json",
  "a//file.json",
  "a/",
  "a/..",
  "a b.json",
])("forbids unsafe relative paths without loading: %s", (ref) => {
  const load = vi.fn<Load>(noLoad);
  expectCode(() => resolveGraph(withRef(ref), load), "REF_FORBIDDEN");
  expect(load).not.toHaveBeenCalled();
});

test.each([
  ["target.json#/a~", "REF_INVALID"],
  ["target.json#/a~2", "REF_INVALID"],
  ["target.json#/a%7E2", "REF_INVALID"],
  ["target.json#/a%", "REF_INVALID"],
  ["target.json#/a%FF", "REF_INVALID"],
  ["target.json#/a#b", "REF_INVALID"],
  ["target.json#/raw[brackets]", "REF_INVALID"],
  ["target.json#/raw{braces}", "REF_INVALID"],
  ["target.json#/café", "REF_INVALID"],
  ["target.json#/a\\b", "REF_INVALID"],
  ["target.json#anchor", "REF_UNSUPPORTED"],
  ["target.json#%252F", "REF_UNSUPPORTED"],
  [17, "REF_INVALID"],
] as const)(
  "rejects malformed fragments and anchors before loading: %j",
  (ref, code) => {
    const load = vi.fn<Load>(noLoad);
    expectCode(() => resolveGraph(withRef(ref), load), code);
    expect(load).not.toHaveBeenCalled();
  },
);

test("allows percent-encoded brackets and Unicode and raw RFC 3986 fragment delimiters", () => {
  const load = vi.fn<Load>(() => ({
    documentId: "target.json",
    document: doc({ $defs: { "[café]?:@+": { type: "string" } } }),
  }));
  const graph = resolveGraph(
    withRef("target.json#/$defs/%5Bcaf%C3%A9%5D?:@+"),
    load,
  );
  expect(graph.refs[0].toPointer).toBe("/$defs/[café]?:@+");
  expect(load.mock.calls).toEqual([["root.json", "target.json"]]);
});

test("hands lexical parent traversals only to the grant-enforcing loader", () => {
  const load = vi.fn<Load>(() => ({
    documentId: "allowed.json",
    document: doc({ type: "string" }),
  }));
  expect(
    resolveGraph(withRef("../shared/model%20%C3%A9.json#"), load).refs[0]
      .toDocumentId,
  ).toBe("allowed.json");
  expect(load.mock.calls).toEqual([["root.json", "../shared/model é.json"]]);
});

test.each([
  "$id",
  "$schema",
  "$anchor",
  "$dynamicAnchor",
  "$dynamicRef",
  "$recursiveRef",
  "$recursiveAnchor",
  "$vocabulary",
  "id",
])(
  "fails at an actual nested schema with unsupported keyword %s",
  (keyword) => {
    const load = vi.fn<Load>(noLoad);
    const root = input({
      components: {
        schemas: {
          Root: { $defs: { Part: { [keyword]: "nope", $ref: "target.json" } } },
        },
      },
    });
    expectCode(() => resolveGraph(root, load), "REF_UNSUPPORTED");
    expect(load).not.toHaveBeenCalled();
  },
);

test.each<Json>([
  { jsonSchemaDialect: "https://dialect.invalid/schema" },
  { webhooks: { received: { $ref: "target.json" } } },
  {
    paths: {
      "/callback": { get: { callbacks: { onEvent: { $ref: "target.json" } } } },
    },
  },
  { paths: { "/trace": { trace: {} } } },
  { components: { examples: { A: { $ref: "target.json" } } } },
  { components: { links: { A: { operationRef: "target.json" } } } },
  { components: { schemas: { Tuple: { items: [{ $ref: "target.json" }] } } } },
  {
    components: {
      schemas: {
        A: {
          discriminator: { propertyName: "kind", mapping: { b: "BareName" } },
        },
      },
    },
  },
])("fails closed without loading in unsupported contexts: %j", (json) => {
  const load = vi.fn<Load>(noLoad);
  expectCode(() => resolveGraph(input(json), load), "REF_UNSUPPORTED");
  expect(load).not.toHaveBeenCalled();
});

test("errors are static, redact paths and loader failures, and attach no cause or pointer", () => {
  const failLoad = vi.fn<Load>(() => {
    throw new Error("SECRET credential and machine path");
  });
  for (const [ref, code, message] of [
    [
      "../SECRET.json#/SECRET",
      "REF_UNRESOLVED",
      "Reference target could not be resolved.",
    ],
    [
      "https://SECRET.invalid/SECRET",
      "REF_FORBIDDEN",
      "Reference location is not permitted.",
    ],
  ]) {
    let thrown: unknown;
    try {
      resolveGraph(withRef(ref), failLoad);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ResolutionError);
    expect(thrown).toMatchObject({ name: "ResolutionError", code, message });
    expect((thrown as Error).stack).not.toContain("SECRET");
    expect(thrown).not.toHaveProperty("cause");
    expect(thrown).not.toHaveProperty("pointer");
  }
  expect(failLoad).toHaveBeenCalledTimes(1);
});

test("preserves a typed loader error without wrapping it", () => {
  const failure = new ResolutionError("REF_DOCUMENT_VALIDATION");
  try {
    resolveGraph(withRef("target.json"), () => {
      throw failure;
    });
  } catch (error) {
    expect(error).toBe(failure);
    return;
  }
  expect.fail("Expected the typed loader error");
});

test("inspects a shared terminal pointer once for many effective paths", () => {
  const name = "x".repeat(16_384);
  const terminal = `/components/pathItems/${name}`;
  const root = input({
    paths: Object.fromEntries(
      Array.from({ length: 128 }, (_, i) => [
        `/path-${i}`,
        { $ref: "#/components/pathItems/Shared" },
      ]),
    ),
    components: {
      pathItems: {
        Shared: { $ref: `#${terminal}` },
        [name]: { get: { responses: { "204": { description: "Synthetic" } } } },
      },
    },
  });
  const parse = vi.spyOn(JSON, "parse");
  try {
    expect(resolveGraph(root, noLoad).refs).toHaveLength(129);
    const key = JSON.stringify([root.rootDocumentId, terminal]);
    expect(parse.mock.calls.filter(([text]) => text === key)).toHaveLength(1);
  } finally {
    parse.mockRestore();
  }
});

test("still rejects duplicate operation IDs introduced by Path Item aliases", () => {
  const item = { $ref: "#/components/pathItems/Shared" };
  const root = input({
    paths: { "/preview": item, "/published": item },
    components: { pathItems: { Shared: { get: { operationId: "list" } } } },
  });
  expectCode(() => resolveGraph(root, noLoad), "OAS_DUPLICATE_OPERATION_ID");
});

test("deduplicates document identity and rejects conflicting digests", () => {
  const root = input({
    components: { schemas: { A: { $ref: "a.json" }, B: { $ref: "b.json" } } },
  });
  const shared: Load = () => ({
    documentId: "__proto__",
    document: doc({ type: "string" }),
  });
  const graph = resolveGraph(root, shared);
  expect(Object.keys(graph.documents)).toEqual(["__proto__", "root.json"]);
  expect(graph.refs).toHaveLength(2);
  expectCode(
    () =>
      resolveGraph(root, (_, path) => ({
        ...shared("", ""),
        document: doc({ type: "string" }, path),
      })),
    "REF_DOCUMENT_CONFLICT",
  );
});

test("enforces exact edge and document limits including zero budgets and the root document", () => {
  const graphWith = (externalCount: number, refs: number) =>
    input(
      {
        components: {
          schemas: Object.fromEntries(
            Array.from({ length: externalCount }, (_, i) => [
              `S${i}`,
              { $ref: `doc${i}.json` },
            ]),
          ),
        },
      },
      { limits: { refs, nonSchemaHops: 0 } },
    );
  const load = vi.fn<Load>((_, path) => ({
    documentId: path,
    document: doc({ type: "string" }),
  }));
  expect(resolveGraph(graphWith(0, 0), load).refs).toEqual([]);
  expectCode(() => resolveGraph(graphWith(1, 0), load), "REF_LIMIT");
  expect(load).not.toHaveBeenCalled();
  expect(
    Object.keys(resolveGraph(graphWith(31, 31), load).documents),
  ).toHaveLength(32);
  expectCode(() => resolveGraph(graphWith(32, 32), load), "REF_LIMIT");
  for (const limits of [
    { refs: 10_001, nonSchemaHops: 64 },
    { refs: 1, nonSchemaHops: 65 },
    { refs: NaN, nonSchemaHops: 64 },
    { refs: 1, nonSchemaHops: -1 },
  ]) {
    expectCode(
      () => resolveGraph({ ...graphWith(0, 0), limits }, load),
      "REF_LIMIT",
    );
  }
});

test("limits pointer prefix expansion in a small document before loading any references", () => {
  const prefix = "x".repeat(16 * 1024);
  const properties = Object.fromEntries(
    Array.from(
      { length: 2_000 },
      (_, i) => [`Ref${i}`, { $ref: "target.json#/$defs/Target" }] as const,
    ),
  );
  const root = input({
    components: {
      schemas: { Start: { properties: { [prefix]: { properties } } } },
    },
  });
  // ASCII fixture: source size is small even though every expanded pointer repeats the prefix.
  expect(JSON.stringify(root.root.json).length).toBeLessThan(110 * 1024);
  const load = vi.fn<Load>(() => ({
    documentId: "target.json",
    document: doc({ $defs: { Target: { type: "string" } } }),
  }));
  expectCode(() => resolveGraph(root, load), "REF_LIMIT");
  expect(load).not.toHaveBeenCalled();
});

test("shares the pointer work ceiling across documents and charges escaped token lengths", () => {
  const prefix = "~/".repeat(4 * 1024);
  const external = doc({
    properties: {
      [prefix]: {
        properties: Object.fromEntries(
          Array.from(
            { length: 300 },
            (_, i) => [`Leaf${i}`, { type: "string" }] as const,
          ),
        ),
      },
    },
  });
  const load = vi.fn<Load>((_, path) => ({
    documentId: path,
    document: external,
  }));
  expect(resolveGraph(withRef("a.json"), load).refs).toHaveLength(1);
  expect(resolveGraph(withRef("b.json"), load).refs).toHaveLength(1);
  load.mockClear();
  const root = input({
    components: { schemas: { A: { $ref: "a.json" }, B: { $ref: "b.json" } } },
  });
  expectCode(() => resolveGraph(root, load), "REF_LIMIT");
  expect(load.mock.calls).toEqual([
    ["root.json", "a.json"],
    ["root.json", "b.json"],
  ]);
});

test("enforces the hard edge ceiling with unique schema sources sharing one target", () => {
  const withEdges = (count: number) =>
    input({
      components: {
        schemas: {
          Target: { type: "string" },
          ...Object.fromEntries(
            Array.from(
              { length: count },
              (_, i) =>
                [`Alias${i}`, { $ref: "#/components/schemas/Target" }] as const,
            ),
          ),
        },
      },
    });
  expect(resolveGraph(withEdges(10_000), noLoad).refs).toHaveLength(10_000);
  expectCode(() => resolveGraph(withEdges(10_001), noLoad), "REF_LIMIT");
});

test("enforces the hop ceiling when alias suffix lengths are already cached", () => {
  const name = (i: number) => `R${String(i).padStart(2, "0")}`;
  const chain = (hops: number) =>
    input({
      components: {
        responses: {
          R00: { description: "terminal" },
          ...Object.fromEntries(
            Array.from(
              { length: hops },
              (_, i) =>
                [
                  name(i + 1),
                  { $ref: `#/components/responses/${name(i)}` },
                ] as const,
            ),
          ),
        },
      },
    });
  expect(resolveGraph(chain(64), noLoad).refs).toHaveLength(64);
  expectCode(() => resolveGraph(chain(65), noLoad), "REF_LIMIT");
});

test("sorts edges and document IDs independently of authored key insertion order", () => {
  const left = ["z", "é", "Z", "a"].map(
    (key) => [key, { $ref: `${encodeURIComponent(key)}.json` }] as const,
  );
  const build = (entries: typeof left) =>
    input({ components: { schemas: Object.fromEntries(entries) } });
  const load = vi.fn<Load>((_, path) => ({
    documentId: path,
    document: doc({ type: "string" }),
  }));
  const a = resolveGraph(build(left), load);
  const calls = load.mock.calls.slice();
  load.mockClear();
  const b = resolveGraph(build(left.slice().reverse()), load);
  expect(load.mock.calls).toEqual(calls);
  expect(Object.keys(b.documents)).toEqual([
    "Z.json",
    "a.json",
    "root.json",
    "z.json",
    "é.json",
  ]);
  expect(a.refs).toEqual(b.refs);
  expect(a.refs.map((edge) => edge.toDocumentId)).toEqual([
    "Z.json",
    "a.json",
    "z.json",
    "é.json",
  ]);
});
