import { describe, expect, it } from "vitest";
import { normalize } from "../../src/normalize/index.js";
import type { Json, ResolvedInput } from "../../src/internal/contracts.js";
import {
  digest,
  localEdge,
  resolved,
  sample,
  sampleOperation,
  samplePath,
} from "./sample.js";

const resource = "catalog-order";
const id = (method: string, path: string) =>
  JSON.stringify([resource, method, path]);
const schema = (pointer: string, document = "root") =>
  JSON.stringify([resource, document, pointer]);
const ok = { description: "OK" };

function catalog(input: ResolvedInput) {
  const result = normalize(input);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result;
}

function reversed(value: Json): Json {
  if (Array.isArray(value)) return value.map(reversed);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .reverse()
      .map(([name, child]) => [name, reversed(child)]),
  );
}

describe("source operation catalog (synthetic resolved rows)", () => {
  it("returns a source-only catalog with original identity and recursive ID edges", () => {
    const {
      value: { catalog: value, operationFindings },
      diagnostics,
    } = catalog(sample);
    expect(operationFindings).toEqual([]);
    expect(diagnostics).toEqual([]);
    expect(Object.keys(value)).toEqual(["sources", "schemas"]);
    const source = value.sources[resource];
    expect(source).toMatchObject({
      id: resource,
      resourceId: resource,
      version: "3.1.0",
      documentDigest: digest,
      kind: "openapi",
    });
    expect(source.operations[id("GET", samplePath)]).toMatchObject({
      id: id("GET", samplePath),
      path: samplePath,
      method: "GET",
      origin: {
        resourceId: resource,
        documentId: "root",
        pointer: sampleOperation,
        sourceVersion: "3.1.0",
      },
      security: [],
      parameters: [
        {
          in: "path",
          name: "itemId",
          required: true,
          style: "simple",
          explode: false,
        },
      ],
    });
    const node = schema("/components/schemas/Item");
    const sibling = schema("/components/schemas/Item/properties/sibling");
    expect(value.schemas[node].properties?.sibling).toBe(sibling);
    expect(value.schemas[sibling].ref).toBe(node);
  });

  it("retains exact paths and applies overrides without reordering surviving parameter/security arrays", () => {
    const path = "/Items/{x}";
    const p = "/paths/~1Items~1{x}";
    const input = resolved(
      {
        openapi: "3.1.0",
        security: [{ a: [] }, {}, { a: [], b: ["second", "first"] }],
        components: {
          securitySchemes: {
            a: { type: "apiKey", in: "header", name: "X-Test" },
            b: { type: "http", scheme: "bearer", bearerFormat: "test" },
          },
          parameters: {
            Token: { name: "Token", in: "header", schema: { type: "string" } },
          },
          headers: { Count: { schema: { type: "integer" } } },
        },
        paths: {
          [path]: {
            parameters: [
              {
                name: "x",
                in: "path",
                required: true,
                schema: { type: "string" },
              },
              { $ref: "#/components/parameters/Token" },
              { name: "zeta", in: "query", schema: { type: "string" } },
            ],
            get: {
              operationId: "repeat",
              tags: ["zeta", "alpha", "alpha"],
              parameters: [
                {
                  name: "filter",
                  in: "query",
                  style: "deepObject",
                  explode: true,
                  allowReserved: true,
                  schema: { type: "object" },
                },
                {
                  name: "token",
                  in: "header",
                  required: true,
                  schema: { type: "integer" },
                },
              ],
              responses: {
                default: { description: "Unexpected" },
                "2XX": ok,
                "204": ok,
                "200": {
                  description: "Found",
                  headers: {
                    "X-Count": { $ref: "#/components/headers/Count" },
                  },
                  content: {
                    "application/xml": { schema: { type: "string" } },
                    "application/json": { schema: { type: "object" } },
                  },
                },
              },
            },
            post: {
              operationId: "repeat",
              security: [],
              requestBody: {
                required: true,
                content: {
                  "multipart/form-data": {
                    schema: {
                      type: "object",
                      properties: {
                        file: { type: "string", format: "binary" },
                      },
                    },
                    encoding: {
                      file: { contentType: "application/octet-stream" },
                    },
                  },
                  "application/json": { schema: false },
                },
              },
              responses: { "201": ok },
            },
          },
          "/items/{x}": {
            get: {
              security: [{}],
              parameters: [
                {
                  name: "x",
                  in: "path",
                  required: true,
                  schema: { type: "integer" },
                },
              ],
              responses: { "200": ok },
            },
          },
        },
      },
      [
        localEdge(`${p}/parameters/1/$ref`, "/components/parameters/Token"),
        localEdge(
          `${p}/get/responses/200/headers/X-Count/$ref`,
          "/components/headers/Count",
        ),
      ],
    );
    const before = JSON.stringify(input);
    const result = catalog(input);
    const { operations, securitySchemes } =
      result.value.catalog.sources[resource];
    expect(Object.keys(operations)).toHaveLength(3);
    const get = operations[id("GET", path)];
    expect(result.diagnostics).toMatchObject([
      { code: "IR_UNSUPPORTED_OPERATION", origin: get.origin },
    ]);
    expect(get.operationId).toBe("repeat");
    expect(get.tags).toEqual(["alpha", "zeta"]);
    expect(get.parameters.map(({ name }) => name)).toEqual([
      "x",
      "zeta",
      "filter",
      "token",
    ]);
    expect(get.parameters[2]).toMatchObject({
      style: "deepObject",
      explode: true,
      allowReserved: true,
    });
    expect(get.parameters[3]).toMatchObject({
      required: true,
      in: "header",
      origin: { pointer: `${p}/get/parameters/1` },
    });
    expect(get.security).toEqual([
      { a: [] },
      {},
      { a: [], b: ["second", "first"] },
    ]);
    expect(get.responses.map(({ status }) => status)).toEqual([
      "200",
      "204",
      "2XX",
      "default",
    ]);
    expect(
      get.responses[0].media.map(({ contentType }) => contentType),
    ).toEqual(["application/json", "application/xml"]);
    expect(get.responses[0].headers).toEqual({
      "X-Count": schema("/components/headers/Count/schema"),
    });
    expect(get.responses[1].media).toEqual([]);
    const post = operations[id("POST", path)];
    expect(post.parameters[1].origin.pointer).toBe(
      "/components/parameters/Token",
    );
    expect(post.operationId).toBe("repeat");
    expect(post.security).toEqual([]);
    expect(post.request).toMatchObject({
      required: true,
      media: [
        { contentType: "application/json" },
        {
          contentType: "multipart/form-data",
          encoding: { file: { contentType: "application/octet-stream" } },
        },
      ],
    });
    expect(operations[id("GET", "/items/{x}")]).not.toHaveProperty(
      "operationId",
    );
    expect(operations[id("GET", "/items/{x}")].security).toEqual([{}]);
    expect(securitySchemes.a).toEqual({
      kind: "apiKey",
      in: "header",
      name: "X-Test",
    });
    const shuffled = {
      ...input,
      refs: [...input.refs].reverse(),
      documents: {
        root: { rawDigest: digest, json: reversed(input.documents.root.json) },
      },
    };
    expect(JSON.stringify(normalize(shuffled))).toBe(JSON.stringify(result));
    expect(JSON.stringify(input)).toBe(before);
  });

  it("keeps route identity when a Path Item is referenced from another logical document", () => {
    const root = resolved({
      openapi: "3.1.0",
      paths: { "/Exact": { $ref: "other.json", summary: "Synthetic alias" } },
    });
    const input: ResolvedInput = {
      ...root,
      documents: {
        other: {
          json: { get: { responses: { "200": ok } } },
          rawDigest: digest,
        },
        ...root.documents,
      },
      refs: [
        {
          fromDocumentId: "root",
          fromPointer: "/paths/~1Exact/$ref",
          toDocumentId: "other",
          toPointer: "",
        },
      ],
    };
    expect(
      catalog(input).value.catalog.sources[resource].operations[
        id("GET", "/Exact")
      ].origin,
    ).toEqual({
      resourceId: resource,
      documentId: "other",
      pointer: "/get",
      sourceVersion: "3.1.0",
    });
    expect(
      normalize({
        ...input,
        documents: {
          ...input.documents,
          other: {
            rawDigest: digest,
            json: {
              summary: "Conflicting summary",
              get: { responses: { "200": ok } },
            },
          },
        },
      }),
    ).toMatchObject({
      ok: false,
      diagnostics: [{ code: "IR_REFERENCE_SIBLINGS" }],
    });
  });

  it("threads unsupported semantics only to the affected Path Item alias despite a shared Origin", () => {
    const input = resolved(
      {
        openapi: "3.1.0",
        paths: {
          "/shortcut/{id}": {
            $ref: "#/components/pathItems/Item",
            parameters: [
              {
                name: "id",
                in: "path",
                required: true,
                schema: { type: "string" },
              },
              {
                name: "filter",
                in: "query",
                schema: { const: { color: "blue" } },
              },
            ],
          },
          "/plain": { $ref: "#/components/pathItems/Item" },
        },
        components: {
          pathItems: {
            Item: {
              get: { operationId: "itemAnnotation", responses: { "200": ok } },
            },
          },
        },
      },
      [
        localEdge("/paths/~1shortcut~1{id}/$ref", "/components/pathItems/Item"),
        localEdge("/paths/~1plain/$ref", "/components/pathItems/Item"),
      ],
    );
    const result = catalog(input);
    const operations = result.value.catalog.sources[resource].operations;
    const op = operations[id("GET", "/shortcut/{id}")];
    const plain = operations[id("GET", "/plain")];
    expect(plain.origin).toEqual(op.origin);
    expect(plain.operationId).toBe(op.operationId);
    expect(plain.id).not.toBe(op.id);
    expect(op.origin.pointer).toBe("/components/pathItems/Item/get");
    expect(op.parameters[0].origin.pointer).toBe(
      "/paths/~1shortcut~1{id}/parameters/0",
    );
    expect(result.diagnostics).toMatchObject([
      { code: "IR_UNSUPPORTED_OPERATION", origin: op.origin },
      { code: "IR_UNSUPPORTED_OPERATION", origin: op.origin },
    ]);
    expect(result.value.operationFindings).toEqual(
      result.diagnostics.map((diagnostic) => ({
        operationId: op.id,
        diagnostic,
      })),
    );
    expect(result.diagnostics[0]).not.toHaveProperty("operationId");
    expect(result.value.catalog).not.toHaveProperty("operationFindings");
    expect(op).not.toHaveProperty("operationFindings");
    expect(
      JSON.stringify(
        normalize({
          ...input,
          refs: [...input.refs].reverse(),
          documents: {
            root: {
              rawDigest: digest,
              json: reversed(input.documents.root.json),
            },
          },
        }),
      ),
    ).toBe(JSON.stringify(result));
  });

  it("diagnoses a non-scalar default-style path parameter and a referenced form object", () => {
    const base = "/paths/~1complex~1{id}/get";
    const input = resolved(
      {
        openapi: "3.1.0",
        paths: {
          "/complex/{id}": {
            get: {
              responses: { "200": ok },
              parameters: [
                {
                  name: "id",
                  in: "path",
                  required: true,
                  schema: { type: "array", items: { type: "integer" } },
                },
              ],
            },
            post: {
              responses: { "200": ok },
              parameters: [
                {
                  name: "id",
                  in: "path",
                  required: true,
                  schema: { type: "string" },
                },
                {
                  name: "query",
                  in: "query",
                  schema: { $ref: "#/components/schemas/Complex" },
                },
              ],
            },
          },
        },
        components: { schemas: { Complex: { type: "object" } } },
      },
      [
        localEdge(
          "/paths/~1complex~1{id}/post/parameters/1/schema/$ref",
          "/components/schemas/Complex",
        ),
      ],
    );
    const { diagnostics } = catalog(input);
    expect(
      diagnostics.map(({ code, origin }) => [code, origin?.pointer]),
    ).toEqual([
      ["IR_UNSUPPORTED_OPERATION", base],
      ["IR_UNSUPPORTED_OPERATION", "/paths/~1complex~1{id}/post"],
    ]);
  });

  it("defers unconstrained parameter and array item shapes without dropping their schemas", () => {
    const responses = { "200": ok };
    const root = "/paths/~1query";
    const query = { name: "q", in: "query" };
    const target = "/components/schemas/Scalar";
    const result = catalog(
      resolved(
        {
          openapi: "3.1.0",
          paths: {
            "/query": {
              get: { responses, parameters: [{ ...query, schema: true }] },
              post: {
                responses,
                parameters: [
                  { ...query, schema: { type: "array", items: {} } },
                ],
              },
              put: {
                responses,
                parameters: [{ ...query, schema: { $ref: `#${target}` } }],
              },
              patch: {
                responses,
                parameters: [
                  {
                    ...query,
                    schema: { type: "array", items: { type: "string" } },
                  },
                ],
              },
            },
          },
          components: { schemas: { Scalar: { type: "integer" } } },
        },
        [localEdge(`${root}/put/parameters/0/schema/$ref`, target)],
      ),
    );
    const { catalog: value, operationFindings } = result.value;
    expect(operationFindings.map(({ operationId }) => operationId)).toEqual([
      id("GET", "/query"),
      id("POST", "/query"),
    ]);
    const operations = value.sources[resource].operations;
    expect(
      value.schemas[operations[id("GET", "/query")].parameters[0].schema]
        .booleanSchema,
    ).toBe(true);
    const array =
      value.schemas[operations[id("POST", "/query")].parameters[0].schema];
    expect(array.items).toBe(schema(`${root}/post/parameters/0/schema/items`));
  });

  it("derives scalar bounds from conjunctions and unions without assuming a bound for open branches", () => {
    const input = (schema: Json) =>
      resolved({
        openapi: "3.1.0",
        paths: {
          "/query": {
            get: {
              parameters: [{ name: "q", in: "query", schema }],
              responses: { "200": ok },
            },
          },
        },
      });
    const supported: Json[] = [
      { allOf: [{ type: "string" }, { minLength: 1 }] },
      { anyOf: [{ const: "blue" }, { const: "green" }] },
      {
        type: "array",
        items: { oneOf: [{ const: "blue" }, { const: "green" }] },
      },
    ];
    for (const schema of supported) {
      expect(catalog(input(schema)).value.operationFindings).toEqual([]);
    }
    const array = { type: "array", items: { type: "string" } };
    const deferred: Json[] = [
      { anyOf: [{ type: "string" }, {}] },
      { anyOf: [{ type: "string" }, array] },
      { oneOf: [{ const: "blue" }, { const: ["blue"] }] },
    ];
    for (const schema of deferred) {
      expect(catalog(input(schema)).value.operationFindings).toMatchObject([
        { operationId: id("GET", "/query") },
      ]);
    }
  });

  it("narrows composed query shapes through $ref siblings and allOf without accepting mixed alternatives", () => {
    const target = "/components/schemas/Mixed";
    const response = { "200": ok };
    const op = (schema: Json) => ({
      responses: response,
      parameters: [{ name: "q", in: "query", schema }],
    });
    const result = catalog(
      resolved(
        {
          openapi: "3.1.0",
          components: {
            schemas: {
              Mixed: {
                anyOf: [
                  { type: "string" },
                  { type: "array", items: { type: "string" } },
                ],
              },
            },
          },
          paths: {
            "/composed": {
              get: op({ type: "string", $ref: `#${target}` }),
              post: op({ allOf: [{ $ref: `#${target}` }, { type: "string" }] }),
              put: op({ $ref: `#${target}` }),
              patch: op({ allOf: [{ $ref: `#${target}` }, { minLength: 1 }] }),
            },
          },
        },
        [
          localEdge("/paths/~1composed/get/parameters/0/schema/$ref", target),
          localEdge(
            "/paths/~1composed/post/parameters/0/schema/allOf/0/$ref",
            target,
          ),
          localEdge("/paths/~1composed/put/parameters/0/schema/$ref", target),
          localEdge(
            "/paths/~1composed/patch/parameters/0/schema/allOf/0/$ref",
            target,
          ),
        ],
      ),
    );
    expect(
      result.value.operationFindings.map(({ operationId }) => operationId),
    ).toEqual([id("PATCH", "/composed"), id("PUT", "/composed")]);
  });

  it("keeps unconstrained cycles deferred and accounts for array item constraints after composition", () => {
    const target = "/components/schemas/Cycle";
    const postSchema: Json = {
      allOf: [{ type: "array" }, { items: { type: "string" } }],
    };
    const op = (schema: Json) => ({
      responses: { "200": ok },
      parameters: [{ name: "q", in: "query", schema }],
    });
    const result = catalog(
      resolved(
        {
          openapi: "3.1.0",
          components: { schemas: { Cycle: { $ref: `#${target}` } } },
          paths: {
            "/query": {
              get: op({ $ref: `#${target}` }),
              post: op(postSchema),
              put: op({
                type: "array",
                items: { type: "string" },
                prefixItems: [{ type: "object" }],
              }),
            },
          },
        },
        [
          localEdge("/paths/~1query/get/parameters/0/schema/$ref", target),
          localEdge(`${target}/$ref`, target),
        ],
      ),
    );
    expect(
      result.value.operationFindings.map(({ operationId }) => operationId),
    ).toEqual([id("GET", "/query"), id("PUT", "/query")]);
  });

  it("rejects a malformed inherited declaration even when the operation overrides it", () => {
    const query = { name: "q", in: "query" };
    const op = {
      parameters: [{ ...query, schema: { type: "integer" } }],
      responses: { "200": ok },
    };
    const root = (inherited: Json) =>
      resolved({
        openapi: "3.1.0",
        paths: {
          "/query": { parameters: [inherited], get: op },
        },
      });
    expect(normalize(root(query))).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "IR_INVALID_STRUCTURE",
          origin: { pointer: "/paths/~1query/parameters/0" },
        },
      ],
    });
    const valid = catalog(
      root({ ...query, style: "deepObject", schema: { type: "object" } }),
    );
    expect(valid.value.operationFindings).toEqual([]);
  });

  it("diagnoses incompatible parameter literals even without declared types", () => {
    const responses = { "200": ok };
    const query = { name: "filter", in: "query" };
    const input = resolved({
      openapi: "3.1.0",
      paths: {
        "/literal": {
          get: {
            responses,
            parameters: [{ ...query, schema: { const: { color: "blue" } } }],
          },
          post: {
            responses,
            parameters: [{ ...query, schema: { enum: [{ color: "blue" }] } }],
          },
          put: {
            responses,
            parameters: [{ ...query, schema: { const: ["blue"] } }],
          },
        },
      },
    });
    expect(
      catalog(input).diagnostics.map(({ code, origin }) => [
        code,
        origin?.pointer,
      ]),
    ).toEqual([
      ["IR_UNSUPPORTED_OPERATION", "/paths/~1literal/get"],
      ["IR_UNSUPPORTED_OPERATION", "/paths/~1literal/post"],
    ]);
  });

  it("keeps unrepresentable operation semantics visible without blocking unrelated catalog entries", () => {
    const input = resolved({
      openapi: "3.1.0",
      paths: {
        "/good": { get: { responses: { "200": ok } } },
        "/deferred": {
          trace: { responses: { "200": ok } },
          get: {
            parameters: [
              {
                name: "filter",
                in: "query",
                style: "deepObject",
                explode: true,
                schema: { type: "string" },
              },
            ],
            responses: {
              "200": {
                description: "Events",
                content: { "text/event-stream": {} },
                headers: {
                  "X-Required": { required: true, schema: { type: "string" } },
                },
              },
            },
          },
        },
      },
      webhooks: { synthetic: {} },
    });
    const {
      value: { catalog: value, operationFindings },
      diagnostics,
    } = catalog(input);
    expect(Object.keys(value.sources[resource].operations)).toEqual([
      id("GET", "/deferred"),
      id("GET", "/good"),
    ]);
    expect(
      diagnostics.map(({ code, severity, origin }) => [
        code,
        severity,
        origin?.pointer,
      ]),
    ).toEqual([
      ["IR_UNSUPPORTED_OPERATION", "warning", "/paths/~1deferred/get"],
      ["IR_UNSUPPORTED_OPERATION", "warning", "/paths/~1deferred/get"],
      ["IR_UNSUPPORTED_OPERATION", "warning", "/paths/~1deferred/get"],
      ["IR_UNSUPPORTED_OPERATION", "warning", "/paths/~1deferred/trace"],
      ["IR_UNSUPPORTED_OPERATION", "warning", "/webhooks"],
    ]);
    expect(operationFindings).toEqual(
      diagnostics.slice(0, 3).map((diagnostic) => ({
        operationId: id("GET", "/deferred"),
        diagnostic,
      })),
    );
  });

  it("preserves an OAS 3.1 operation with no declared responses and defers selection", () => {
    const result = catalog(
      resolved({ openapi: "3.1.0", paths: { "/unspecified": { get: {} } } }),
    );
    const op =
      result.value.catalog.sources[resource].operations[
        id("GET", "/unspecified")
      ];
    expect(op.responses).toEqual([]);
    expect(result.diagnostics).toMatchObject([
      { code: "IR_UNSUPPORTED_OPERATION", origin: op.origin },
    ]);
  });

  it("detects media collisions across parameter case, order and quoted values", () => {
    const input = resolved({
      openapi: "3.1.0",
      paths: {
        "/media": {
          get: {
            responses: {
              "200": {
                description: "OK",
                content: {
                  'text/plain; charset=utf-8; profile="synthetic;one"': {},
                  'TEXT/PLAIN; PROFILE="synthetic;one"; CHARSET="UTF-8"': {},
                },
              },
            },
          },
        },
      },
    });
    expect(normalize(input)).toMatchObject({
      ok: false,
      diagnostics: [{ code: "IR_MEDIA_COLLISION" }],
    });
  });

  it.each([
    [
      "IR_ROUTE_COLLISION",
      resolved({ openapi: "3.1.0", paths: { "/x/{a}": {}, "/x/{b}": {} } }),
    ],
    [
      "IR_PARAMETER_COLLISION",
      resolved({
        openapi: "3.1.0",
        paths: {
          "/x": {
            parameters: [
              { name: "X-Case", in: "header", schema: {} },
              { name: "x-case", in: "header", schema: {} },
            ],
          },
        },
      }),
    ],
    [
      "IR_HEADER_COLLISION",
      resolved({
        openapi: "3.1.0",
        paths: {
          "/x": {
            get: {
              responses: {
                "200": {
                  description: "OK",
                  headers: {
                    "X-Case": { schema: {} },
                    "x-case": { schema: {} },
                  },
                },
              },
            },
          },
        },
      }),
    ],
    [
      "IR_MEDIA_COLLISION",
      resolved({
        openapi: "3.1.0",
        paths: {
          "/x": {
            get: {
              responses: {
                "200": {
                  description: "OK",
                  content: { "Application/JSON": {}, "application/json": {} },
                },
              },
            },
          },
        },
      }),
    ],
    [
      "IR_UNKNOWN_SECURITY_SCHEME",
      resolved({
        openapi: "3.1.0",
        paths: {},
        security: [{ constructor: [] }],
      }),
    ],
    [
      "IR_INVALID_STRUCTURE",
      resolved({
        openapi: "3.1.0",
        paths: { "/x/{id}": { get: { responses: { "200": ok } } } },
      }),
    ],
    [
      "IR_INVALID_STRUCTURE",
      resolved({
        openapi: "3.1.0",
        paths: { "/x": { get: { responses: { "2xx": ok } } } },
      }),
    ],
    [
      "IR_REFERENCE_SIBLINGS",
      resolved(
        {
          openapi: "3.1.0",
          paths: { "/x": { $ref: "#/paths/~1y", get: {} }, "/y": { get: {} } },
        },
        [localEdge("/paths/~1x/$ref", "/paths/~1y")],
      ),
    ],
    [
      "IR_REFERENCE_CYCLE",
      resolved(
        {
          openapi: "3.1.0",
          paths: {
            "/x": { $ref: "#/paths/~1y" },
            "/y": { $ref: "#/paths/~1x" },
          },
        },
        [
          localEdge("/paths/~1x/$ref", "/paths/~1y"),
          localEdge("/paths/~1y/$ref", "/paths/~1x"),
        ],
      ),
    ],
  ] as const)(
    "fails structurally with %s and no usable output",
    (code, input) => {
      const result = normalize(input);
      expect(result).toMatchObject({
        ok: false,
        diagnostics: [{ code, severity: "error", phase: "normalize" }],
      });
      expect(result).not.toHaveProperty("value");
      expect(result).not.toHaveProperty("operationFindings");
    },
  );
});
