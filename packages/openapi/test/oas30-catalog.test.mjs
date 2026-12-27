import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import process from "node:process";
import { URL } from "node:url";
import { describe, expect, test } from "vitest";
import { admit, admitText } from "./oas30-controls/catalog.mjs";

const id = (method, path) => JSON.stringify(["items", method, path]);
const schema = (pointer) => JSON.stringify(["items", "root", pointer]);
const model = (name) => schema("/components/schemas/" + name);
const origin = (pointer, sourceVersion = "3.0.4") => ({
  resourceId: "items",
  documentId: "root",
  pointer,
  sourceVersion,
});
const ref = (name) => ({ $ref: "#/components/schemas/" + name });
const string = { type: "string" };
const array = { type: "array", items: string };
const content = (schema) => ({ "application/json": { schema } });
const response = (schema = string) => ({
  description: "Synthetic",
  content: content(schema),
});
const operation = (schema) => ({ responses: { 200: response(schema) } });
const pathParam = (name) => ({
  name,
  in: "path",
  required: true,
  schema: string,
});
const query = { name: "q", in: "query", schema: string };
const document = (paths, components = {}) => ({
  openapi: "3.0.4",
  info: { title: "Synthetic-only-marker", version: "1" },
  paths: { "/items": { get: operation() }, ...paths },
  components,
});

function success(result, clean = true) {
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  if (clean) {
    expect(result.diagnostics).toEqual([]);
    expect(result.value.operationFindings).toEqual([]);
  }
  return result.value;
}

function failure(result, phase, code) {
  expect(result.ok).toBe(false);
  expect(result).not.toHaveProperty("value");
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([
    expect.objectContaining({ phase, code }),
  ]);
  for (const diagnostic of result.diagnostics) {
    if (diagnostic.origin)
      expect(diagnostic.origin).toMatchObject({
        resourceId: "items",
        documentId: "root",
      });
  }
  expect(JSON.stringify(result.diagnostics)).not.toMatch(
    /Synthetic-only-marker|oas30-catalog-|\/Users\/|\/private\/|node_modules|stack|stderr/,
  );
}

function fixture(format, version) {
  const url = new URL(
    "../../../fixtures/contracts/catalog-order/openapi-3.0." + format,
    import.meta.url,
  );
  return readFileSync(url, "utf8").replace('"3.0.3"', JSON.stringify(version));
}

const mac = describe.runIf(process.platform === "darwin");
mac("configured OAS 3.0 catalog", () => {
  test.each(["3.0.0", "3.0.1", "3.0.2", "3.0.3", "3.0.4"])(
    "%s: exact catalog-order equivalence and global annotation uniqueness",
    async (version) => {
      const expected = JSON.parse(fixture("json", version));
      const semantics = [];
      const digests = new Set();
      for (const format of ["json", "yaml"]) {
        const text = fixture(format, version);
        const rawDigest =
          "sha256:" + createHash("sha256").update(text).digest("hex");
        const value = success(await admitText(text, format));
        const {
          resolved,
          catalog: { sources, schemas },
        } = value;
        expect(resolved).toEqual({
          resourceId: "items",
          rootDocumentId: "root",
          dialect: version,
          documents: { root: { json: expected, rawDigest } },
          refs: expect.any(Array),
        });
        expect(
          Object.isFrozen(
            resolved.documents.root.json.components.schemas.Category,
          ),
        ).toBe(true);
        expect(resolved.refs).toHaveLength(11);
        const source = sources.items;
        expect(source).toMatchObject({
          id: "items",
          resourceId: "items",
          kind: "openapi",
          version,
          documentDigest: rawDigest,
          securitySchemes: {
            CatalogKey: { kind: "apiKey", in: "header", name: "X-Catalog-Key" },
          },
        });
        const get = id("GET", "/catalog/items/{itemId}");
        const post = id("POST", "/orders");
        const audit = id("GET", "/internal/audit");
        expect(Object.keys(source.operations)).toEqual(
          [get, post, audit].sort(),
        );
        const itemAt = "/paths/~1catalog~1items~1{itemId}/get";
        expect(source.operations[get]).toMatchObject({
          id: get,
          operationId: "lookupItem",
          security: [],
          origin: origin(itemAt, version),
          responses: [
            {
              status: "200",
              headers: {
                "X-Trace": schema(
                  itemAt + "/responses/200/headers/X-Trace/schema",
                ),
              },
            },
            { status: "404" },
          ],
        });
        expect(source.operations[audit]).not.toHaveProperty("operationId");
        const order = source.operations[post];
        expect(order).toMatchObject({
          operationId: "submitOrder",
          security: [{ CatalogKey: [] }],
          request: { required: true },
        });
        expect(schemas[order.request.media[0].schema].ref).toBe(
          model("OrderRequest"),
        );
        expect(
          order.responses.map(({ status, media }) => [
            status,
            schemas[media[0].schema].ref,
          ]),
        ).toEqual([
          ["201", model("Order")],
          ["400", model("Problem")],
        ]);
        expect(Object.keys(schemas)).toHaveLength(27);
        for (const node of Object.values(schemas)) {
          expect(node.id).toBe(schema(node.origin.pointer));
          expect(node.origin).toEqual(origin(node.origin.pointer, version));
        }
        expect(schemas[model("Category/properties/children/items")].ref).toBe(
          model("Category"),
        );
        expect(schemas[model("Category/properties/featured")].ref).toBe(
          model("CatalogItem"),
        );
        expect(schemas[model("CatalogItem/properties/category")].ref).toBe(
          model("Category"),
        );
        digests.add(rawDigest);
        // Only the original byte digests differ between these encodings.
        const semantic = globalThis.structuredClone(value);
        delete semantic.resolved.documents.root.rawDigest;
        delete semantic.catalog.sources.items.documentDigest;
        semantics.push(semantic);
        failure(
          await admitText(
            text.replace('"submitOrder"', '"lookupItem"'),
            format,
          ),
          "resolve",
          "OAS_DUPLICATE_OPERATION_ID",
        );
      }
      expect(digests.size).toBe(2);
      expect(semantics[1]).toStrictEqual(semantics[0]);
    },
    30000,
  );

  test("aliases retain declaration origins, distinct route IDs and effective parameter and security overrides", async () => {
    const path = "/Case/{id}";
    const alias = "/case/{id}";
    const at = "/paths/~1Case~1{id}";
    const doc = document(
      {
        [path]: {
          parameters: [
            pathParam("id"),
            { $ref: "#/components/parameters/Tags" },
            query,
          ],
          get: {
            ...operation(),
            parameters: [
              {
                ...query,
                schema: array,
                required: true,
                style: "form",
                explode: false,
                allowReserved: false,
                allowEmptyValue: false,
              },
            ],
          },
          put: {
            security: [],
            requestBody: { $ref: "#/components/requestBodies/Input" },
            responses: { 201: { $ref: "#/components/responses/Created" } },
          },
        },
        [alias]: { $ref: "#/paths/~1Case~1%7Bid%7D" },
      },
      {
        parameters: { Tags: { name: "tags", in: "query", schema: array } },
        requestBodies: { Input: { content: content(ref("Alias")) } },
        responses: { Created: response(ref("Alias")) },
        schemas: { Alias: ref("Text"), Text: string },
        securitySchemes: {
          key: { type: "apiKey", in: "query", name: "key" },
          bearer: { type: "http", scheme: "bearer" },
        },
      },
    );
    doc.security = [{ key: [], bearer: [] }, {}];
    const {
      catalog: {
        sources: { items },
        schemas,
      },
    } = success(await admit(doc));
    for (const route of [path, alias]) {
      const get = items.operations[id("GET", route)];
      expect(get).toMatchObject({
        id: id("GET", route),
        path: route,
        origin: origin(at + "/get"),
        security: doc.security,
      });
      expect(get.parameters).toEqual([
        {
          name: "id",
          in: "path",
          required: true,
          style: "simple",
          explode: false,
          allowReserved: false,
          schema: schema(at + "/parameters/0/schema"),
          origin: origin(at + "/parameters/0"),
        },
        {
          name: "tags",
          in: "query",
          required: false,
          style: "form",
          explode: true,
          allowReserved: false,
          schema: schema("/components/parameters/Tags/schema"),
          origin: origin("/components/parameters/Tags"),
        },
        {
          name: "q",
          in: "query",
          required: true,
          style: "form",
          explode: false,
          allowReserved: false,
          schema: schema(at + "/get/parameters/0/schema"),
          origin: origin(at + "/get/parameters/0"),
        },
      ]);
      const put = items.operations[id("PUT", route)];
      expect(put.security).toEqual([]);
      expect(put.parameters[2]).toMatchObject({
        name: "q",
        required: false,
        explode: true,
        origin: origin(at + "/parameters/2"),
      });
      expect(put.request.required).toBe(false);
      for (const [media, declaration] of [
        [put.request.media, "requestBodies/Input"],
        [put.responses[0].media, "responses/Created"],
      ]) {
        const pointer =
          "/components/" + declaration + "/content/application~1json/schema";
        expect(media).toEqual([
          { contentType: "application/json", schema: schema(pointer) },
        ]);
        expect(schemas[schema(pointer)]).toMatchObject({
          origin: origin(pointer),
          ref: model("Alias"),
        });
      }
    }
    expect(schemas[model("Alias")].ref).toBe(model("Text"));
  });

  test("presence, null, open objects, formats and constraints remain independent", async () => {
    const fields = {
      name: {
        type: "string",
        nullable: true,
        enum: ["a", null],
        minLength: 1,
        maxLength: 5,
        pattern: "^[a-z]+$",
      },
      count: {
        type: "integer",
        format: "int32",
        minimum: 0,
        exclusiveMinimum: true,
        maximum: 8,
        exclusiveMaximum: false,
      },
      price: {
        type: "number",
        minimum: -1,
        maximum: 5,
        exclusiveMaximum: true,
        multipleOf: 0.125,
      },
      tags: { ...array, minItems: 0, maxItems: 3, uniqueItems: true },
      enabled: { type: "boolean", enum: [false] },
      day: { type: "string", format: "date" },
      time: { type: "string", format: "date-time" },
    };
    const {
      catalog: { schemas },
    } = success(
      await admit(
        document(
          { "/items": { get: operation(ref("Data")) } },
          {
            schemas: {
              Data: {
                type: "object",
                required: ["name"],
                properties: fields,
                additionalProperties: false,
                minProperties: 1,
                maxProperties: 7,
              },
              Open: { type: "object", additionalProperties: true },
              Implicit: { type: "object" },
            },
          },
        ),
        "yaml",
      ),
    );
    const data = schemas[model("Data")];
    expect(data).toMatchObject({
      required: ["name"],
      additionalProperties: false,
    });
    expect(data.constraints).toEqual({ minProperties: 1, maxProperties: 7 });
    expect(schemas[model("Open")].additionalProperties).toBe(true);
    expect(schemas[model("Implicit")]).not.toHaveProperty(
      "additionalProperties",
    );
    const field = (name) => schemas[data.properties[name]];
    expect(field("name")).toMatchObject({
      types: ["null", "string"],
      enum: ["a", null],
    });
    expect(field("name").constraints).toEqual({
      minLength: 1,
      maxLength: 5,
      pattern: fields.name.pattern,
    });
    expect(field("count")).toMatchObject({
      types: ["integer"],
      format: "int32",
    });
    expect(field("count").constraints).toEqual({
      exclusiveMinimum: 0,
      maximum: 8,
    });
    expect(field("price").constraints).toEqual({
      minimum: -1,
      exclusiveMaximum: 5,
      multipleOf: 0.125,
    });
    expect(field("tags").constraints).toEqual({
      minItems: 0,
      maxItems: 3,
      uniqueItems: true,
    });
    expect(field("enabled").enum).toEqual([false]);
    expect(field("day").format).toBe("date");
    expect(field("time").format).toBe("date-time");
  });

  test("schema exclusions stay attached to the affected nodes, including unused components", async () => {
    const deferred = {
      Untyped: { properties: { name: string } },
      Ambiguous: { nullable: true },
      MissingNull: { ...string, nullable: true, enum: ["x"] },
      WrongEnum: { type: "integer", enum: [1.5] },
      Extras: { type: "object", additionalProperties: string },
      Read: { ...string, readOnly: true },
      Write: { ...string, writeOnly: true },
      Binary: { ...string, format: "binary" },
      Unknown: { ...string, format: "uuid" },
      Long: { type: "integer", format: "int64" },
      Default: { ...string, default: "synthetic" },
      All: { allOf: [ref("Text")] },
      Any: { anyOf: [ref("Text")] },
      Not: { ...string, not: ref("Text") },
      Choice: {
        oneOf: [ref("Cat"), ref("Dog")],
        discriminator: {
          propertyName: "kind",
          mapping: { c: "Cat", d: "#/components/schemas/Dog" },
        },
      },
    };
    const supported = {
      Text: string,
      Cat: { type: "object", properties: { kind: string } },
      Dog: { type: "object", properties: { kind: string } },
    };
    const doc = document(
      { "/items": { get: operation(ref("Choice")) } },
      { schemas: { ...supported, ...deferred } },
    );
    const result = await admit(doc);
    const {
      catalog: { schemas },
      resolved,
    } = success(result, false);
    for (const name of Object.keys(supported))
      expect(schemas[model(name)].unsupported ?? []).toEqual([]);
    for (const name of Object.keys(deferred)) {
      const node = schemas[model(name)];
      expect(node.unsupported?.length, name).toBeGreaterThan(0);
      for (const pointer of node.unsupported) {
        expect(result.diagnostics).toContainEqual(
          expect.objectContaining({
            phase: "normalize",
            code: "IR_UNSUPPORTED_KEYWORD",
            severity: "warning",
            schemaId: node.id,
            origin: origin(pointer),
          }),
        );
      }
    }
    for (const [name, key] of [
      ["All", "allOf"],
      ["Any", "anyOf"],
      ["Choice", "oneOf"],
    ]) {
      const edges = schemas[model(name)][key];
      expect(edges.map((edge) => schemas[edge].ref)).toEqual(
        name === "Choice" ? [model("Cat"), model("Dog")] : [model("Text")],
      );
      expect(schemas[model(name)].unsupported).toContain(
        "/components/schemas/" + name + "/" + key,
      );
    }
    const choice = schemas[model("Choice")];
    expect(choice.unsupported).toContain(
      "/components/schemas/Choice/discriminator",
    );
    expect(choice.discriminator).toMatchObject({
      property: "kind",
      mapping: { c: model("Cat"), d: model("Dog") },
    });
    expect(resolved.documents.root.json).toEqual(doc);
    for (const [from, to] of [
      ["Choice/discriminator/mapping/c", "Cat"],
      ["Choice/discriminator/mapping/d", "Dog"],
      ["Not/not/$ref", "Text"],
    ]) {
      expect(resolved.refs).toContainEqual({
        fromDocumentId: "root",
        fromPointer: "/components/schemas/" + from,
        toDocumentId: "root",
        toPointer: "/components/schemas/" + to,
      });
    }
    deferred.Choice.discriminator.mapping.c = "Text";
    failure(await admit(doc), "normalize", "IR_DISCRIMINATOR_TARGET");
  });

  test("transport findings use the affected method and exact route, not annotations or shared origins", async () => {
    const body = { content: content(string) };
    const parameter = (value) => ({ ...operation(), parameters: [value] });
    const withResponse = (value) => ({
      responses: { 200: { ...response(), ...value } },
    });
    const cases = {
      header: parameter({ ...query, in: "header" }),
      cookie: parameter({ ...query, in: "cookie" }),
      reserved: parameter({ ...query, allowReserved: true }),
      empty: parameter({ ...query, allowEmptyValue: true }),
      style: parameter({
        ...query,
        schema: array,
        style: "pipeDelimited",
        explode: false,
      }),
      content: parameter({ name: "q", in: "query", content: content(string) }),
      object: parameter({ ...query, schema: { type: "object" } }),
      nested: parameter({ ...query, schema: { type: "array", items: array } }),
      nullable: parameter({ ...query, schema: { ...string, nullable: true } }),
      body: { ...operation(), requestBody: body },
      range: { responses: { "2XX": response() } },
      fallback: { responses: { 200: response(), default: response() } },
      multiple: { responses: { 200: response(), 201: response() } },
      absent: { responses: { 404: response() } },
      noContent: { responses: { 204: { description: "None" } } },
      missing: withResponse({ content: { "application/json": {} } }),
      media: withResponse({
        content: { ...content(string), "text/plain": { schema: string } },
      }),
      stream: withResponse({
        content: { "text/event-stream": { schema: string } },
      }),
      links: withResponse({ links: { related: { operationId: "clean" } } }),
      headers: withResponse({ headers: { "X-List": { schema: array } } }),
    };
    const paths = {
      "/items": {
        get: { ...operation(), operationId: "clean" },
        post: { ...operation(), requestBody: body },
        put: operation(),
        patch: operation(),
      },
    };
    const blocked = new Set();
    for (const [name, get] of Object.entries(cases)) {
      paths["/" + name] = { get };
      blocked.add(id("GET", "/" + name));
    }
    for (const method of ["delete", "head", "options"]) {
      paths["/items"][method] = operation();
      blocked.add(id(method.toUpperCase(), "/items"));
    }
    paths["/alias"] = { $ref: "#/paths/~1header" };
    blocked.add(id("GET", "/alias"));
    for (const [name, media] of [
      ["multipart", { "multipart/form-data": { schema: { type: "object" } } }],
      [
        "encoding",
        {
          "application/json": {
            schema: { type: "object", properties: { q: string } },
            encoding: { q: { explode: true } },
          },
        },
      ],
    ]) {
      paths["/" + name] = {
        post: { ...operation(), requestBody: { content: media } },
      };
      blocked.add(id("POST", "/" + name));
    }
    const doc = document(paths);
    const result = await admit(doc, "yaml");
    const {
      catalog: {
        sources: { items },
      },
      operationFindings,
    } = success(result, false);
    expect(
      new Set(operationFindings.map((finding) => finding.operationId)),
    ).toEqual(blocked);
    expect(Object.keys(items.operations)).toHaveLength(blocked.size + 4);
    for (const { operationId, diagnostic } of operationFindings) {
      const op = items.operations[operationId];
      expect(op.id).toBe(operationId);
      expect(diagnostic).toMatchObject({
        phase: "normalize",
        code: "IR_UNSUPPORTED_OPERATION",
        severity: "warning",
        origin: {
          resourceId: "items",
          documentId: "root",
          sourceVersion: "3.0.4",
        },
      });
      expect(result.diagnostics).toContainEqual(diagnostic);
    }
    expect(items.operations[id("GET", "/alias")].origin).toEqual(
      origin("/paths/~1header/get"),
    );
    expect(await admit(doc, "yaml")).toEqual(result);
  });

  const route = (path, item) => ({ [path]: item });
  const plain = route("/other", { get: operation() });
  const templated = (name, path = "/other/{id}") =>
    route(path, { parameters: [pathParam(name)], get: operation() });
  const parameters = (scope, name) => {
    const declarations = [query, { ...query, name, required: true }];
    return route(
      "/other",
      scope === "path"
        ? { parameters: declarations, get: operation() }
        : { get: { ...operation(), parameters: declarations } },
    );
  };
  const secured = (security) =>
    route("/other", { get: { ...operation(), security } });
  const shared = (annotation) => ({
    "/other": { get: { ...operation(), ...annotation } },
    "/alias": { $ref: "#/paths/~1other" },
  });
  test.each([
    [
      "unbalanced template",
      plain,
      route("/other/{id", { get: operation() }),
      "IR_INVALID_STRUCTURE",
    ],
    [
      "empty placeholder",
      plain,
      route("/other/{}", { get: operation() }),
      "IR_INVALID_STRUCTURE",
    ],
    [
      "missing parameter",
      templated("id"),
      route("/other/{id}", { get: operation() }),
      "IR_INVALID_STRUCTURE",
    ],
    [
      "mismatched parameter",
      templated("id"),
      templated("x"),
      "IR_INVALID_STRUCTURE",
    ],
    ...["path", "operation"].map((scope) => [
      scope + " duplicates",
      parameters(scope, "other"),
      parameters(scope, "q"),
      "IR_PARAMETER_COLLISION",
    ]),
    [
      "unknown scheme",
      secured([{ key: [] }]),
      secured([{ unknown: [] }]),
      "IR_UNKNOWN_SECURITY_SCHEME",
    ],
    [
      "non-OAuth scopes",
      secured([{ key: [] }]),
      secured([{ key: ["read"] }]),
      "IR_INVALID_STRUCTURE",
    ],
    [
      "equivalent route",
      templated("other", "/other/{other}"),
      templated("other", "/known/{other}"),
      "IR_ROUTE_COLLISION",
    ],
    [
      "alias annotation",
      shared({}),
      shared({ operationId: "duplicate" }),
      "OAS_DUPLICATE_OPERATION_ID",
    ],
    [
      "TRACE",
      plain,
      route("/other", { trace: operation() }),
      "REF_UNSUPPORTED",
    ],
    [
      "callback",
      plain,
      route("/other", {
        get: {
          ...operation(),
          callbacks: {
            event: { "{$request.body#/url}": { post: operation() } },
          },
        },
      }),
      "REF_UNSUPPORTED",
    ],
  ])(
    "global refusal even away from the configured route: %s",
    async (_, control, invalid, code) => {
      const input = (paths) =>
        document(
          {
            "/known/{id}": { parameters: [pathParam("id")], get: operation() },
            ...paths,
          },
          {
            securitySchemes: {
              key: { type: "apiKey", in: "header", name: "X-Key" },
            },
          },
        );
      success(await admit(input(control)));
      failure(
        await admit(input(invalid)),
        code.startsWith("IR_") ? "normalize" : "resolve",
        code,
      );
    },
    15000,
  );
});
