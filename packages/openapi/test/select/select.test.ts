import { describe, expect, it } from "vitest";
import aliases from "../../../../fixtures/expected/diagnostics/path-item-alias.json" with { type: "json" };
import diagnostics from "../../../../fixtures/expected/diagnostics/selection.json" with { type: "json" };
import deferred from "../../../../fixtures/expected/diagnostics/unsupported-schema.json" with { type: "json" };
import baseline from "../../../../fixtures/expected/ir/catalog-order.selection.json" with { type: "json" };
import edges from "../../../../fixtures/expected/ir/schema-edges.selection.json" with { type: "json" };
import { select } from "../../src/select/index.js";
import type { ContractIR, Diagnostic } from "@frontspan/core";
import type { Select } from "../../src/internal/contracts.js";
import {
  catalog,
  catalogIntents,
  catalogOrder,
  catalogResource,
  intent,
  media,
  modelId,
  node,
  operation,
  operationId,
  origin,
  schemaId,
} from "./catalog.js";

type SourceCatalog = Parameters<Select>[0];
type SchemaNode = SourceCatalog["schemas"][string];
type ExplicitSelection = Parameters<Select>[1][number];
type OperationFinding = Parameters<Select>[2][number];
type SelectionResult = ReturnType<Select>;

const selectUnblocked = (
  catalog: SourceCatalog,
  intents: readonly ExplicitSelection[],
) => select(catalog, intents, []);

function selected(result: SelectionResult): ContractIR {
  expect(result.ok).toBe(true);
  expect(result.diagnostics).toEqual([]);
  if (!result.ok) throw new Error("Expected selected IR");
  return result.value;
}

function failed(result: SelectionResult) {
  expect(result.ok).toBe(false);
  expect(result).not.toHaveProperty("value");
  for (const diagnostic of result.diagnostics) {
    expect(diagnostic).toMatchObject({ severity: "error", phase: "select" });
  }
  return result.diagnostics;
}

function reverseMapOrder<T>(value: T): T {
  if (Array.isArray(value)) return value.map(reverseMapOrder) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([key, child]) => [key, reverseMapOrder(child)]),
    ) as T;
  }
  return value;
}

function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

describe("private operation selection", () => {
  it("exposes nothing for empty selection even when the catalog is populated", () => {
    expect(selected(selectUnblocked(catalogOrder, []))).toEqual({
      irVersion: 1,
      endpoints: {},
      schemas: {},
      sources: {},
    });
  });

  it("keeps only explicit endpoints and their complete recursive model closure", () => {
    const ir = selected(selectUnblocked(catalogOrder, catalogIntents));
    const source = ir.sources[baseline.resourceId]!;
    expect(ir.irVersion).toBe(1);
    expect(Object.keys(ir.sources)).toEqual([baseline.resourceId]);
    expect(source).toMatchObject({
      version: "3.1.0",
      documentDigest: `sha256:${"0".repeat(64)}`,
    });
    expect(Object.keys(ir.endpoints)).toEqual(
      baseline.selected.map(({ id }) => id),
    );
    expect(Object.keys(source.operations)).toHaveLength(
      baseline.selected.length,
    );
    for (const expected of baseline.selected) {
      const endpoint = ir.endpoints[expected.id]!;
      const id = operationId(
        baseline.resourceId,
        expected.method,
        expected.path,
      );
      const operation = source.operations[id]!;
      expect(endpoint.id).toBe(expected.id);
      expect(endpoint.source).toEqual({
        resourceId: baseline.resourceId,
        operationId: id,
      });
      expect(operation.operationId).toBe(expected.originalOperationId);
      expect(operation.security).toEqual(expected.security);
      expect(operation.origin.documentId).toBe("synthetic.openapi.json");
      expect(operation.origin.sourceVersion).toBe(source.version);
      expect(endpoint.success.map(({ status }) => status)).toEqual(
        expected.success,
      );
      expect(endpoint.errors.map(({ status }) => status)).toEqual(
        expected.errors,
      );
      expect(
        endpoint.success.flatMap(({ media }) =>
          media.map(({ contentType }) => contentType),
        ),
      ).toEqual(expected.responseMedia);
      expect(endpoint.parameters.map(({ name }) => name)).toEqual(
        expected.parameters,
      );
      if (expected.responseHeaders)
        expect(Object.keys(endpoint.success[0]!.headers)).toEqual(
          expected.responseHeaders,
        );
      if (expected.requestMedia) {
        expect(
          endpoint.request?.media.map(({ contentType }) => contentType),
        ).toEqual(expected.requestMedia);
        expect(endpoint.request?.required).toBe(expected.requestRequired);
      } else {
        expect(endpoint).not.toHaveProperty("request");
      }
    }
    for (const { method, path } of baseline.unselected) {
      expect(
        Object.hasOwn(
          source.operations,
          operationId(baseline.resourceId, method, path),
        ),
      ).toBe(false);
    }
    const id = (name: string) => modelId(baseline.resourceId, name);
    expect(Object.keys(ir.schemas)).toEqual(
      [
        ...baseline.retainedNamedSchemas.map(id),
        id("ItemId"),
        id("Trace"),
        schemaId(
          baseline.resourceId,
          "/components/schemas/Category/properties/children",
        ),
      ].sort(),
    );
    for (const omitted of baseline.omittedNamedSchemas)
      expect(Object.hasOwn(ir.schemas, id(omitted))).toBe(false);
    for (const [from, ...steps] of baseline.referencePaths) {
      const target = steps.pop()!;
      let current = id(from!);
      for (const step of steps) {
        const schema = ir.schemas[current]!;
        current = step === "items" ? schema.items! : schema.properties![step]!;
      }
      expect(current).toBe(id(target));
    }
  });

  it("rejects an empty endpoint when any declared success has body media", () => {
    const [createOrder, getItem] = catalogIntents;
    const empty = { ...createOrder, response: { kind: "empty" } } as const;
    const expected = [
      { code: "IR_RESPONSE_KIND_MISMATCH", endpointId: empty.id },
    ];
    expect(
      failed(selectUnblocked(catalogOrder, [getItem, empty])),
    ).toMatchObject(expected);

    const withRange = operation(catalogResource, "POST", "/orders", {
      responses: [
        { status: "204", media: [], headers: {} },
        { status: "2XX", media: [media()], headers: {} },
      ],
    });
    expect(
      failed(
        selectUnblocked(catalog(catalogResource, [withRange], []), [empty]),
      ),
    ).toMatchObject(expected);
  });

  it("keeps a valid empty 204 and preserves the declared JSON error model", () => {
    const r = "empty-response";
    const error = modelId(r, "Problem");
    const remove = operation(r, "DELETE", "/items", {
      responses: [
        { status: "204", media: [], headers: {} },
        { status: "404", media: [media(error)], headers: {} },
      ],
    });
    const input = catalog(
      r,
      [remove],
      [node(r, "/components/schemas/Problem", { types: ["object"] })],
    );
    const empty = {
      ...intent("items.remove", r, "DELETE", "/items"),
      response: { kind: "empty" },
    } as const;
    const ir = selected(selectUnblocked(input, [empty]));
    expect(ir.endpoints[empty.id]).toMatchObject({
      responseKind: "empty",
      success: [{ status: "204", media: [], headers: {} }],
      errors: [{ status: "404", media: [media(error)], headers: {} }],
    });
    expect(Object.keys(ir.schemas)).toEqual([error]);
  });

  it("matches exact resource, uppercase method, and path rather than operationId or a wildcard", () => {
    const r = "a";
    const s = "b";
    const a = catalog(
      r,
      [
        operation(r, "GET", "/Items/{id}", { operationId: "sameId" }),
        operation(r, "POST", "/Items/{id}", { operationId: "sameId" }),
      ],
      [],
    );
    const b = catalog(
      s,
      [operation(s, "GET", "/Items/{id}", { operationId: "sameId" })],
      [],
    );
    const input: SourceCatalog = {
      sources: { ...a.sources, ...b.sources },
      schemas: {},
    };
    const first = intent("alpha.details", r, "GET", "/Items/{id}");
    const alias = intent("alpha.alias", r, "GET", "/Items/{id}");
    const other = intent("beta.details", s, "GET", "/Items/{id}");
    const post = intent("alpha.create", r, "POST", "/Items/{id}");
    const ir = selected(selectUnblocked(input, [first, alias, other, post]));
    expect(ir.endpoints[first.id]?.source).toEqual(
      ir.endpoints[alias.id]?.source,
    );
    expect(ir.endpoints[other.id]?.source.operationId).not.toBe(
      ir.endpoints[first.id]?.source.operationId,
    );
    expect(ir.endpoints[post.id]?.source.operationId).not.toBe(
      ir.endpoints[first.id]?.source.operationId,
    );
    expect(Object.keys(ir.sources[r]!.operations)).toHaveLength(2);
    for (const path of [
      "sameId",
      "*",
      "/items/{id}",
      "/Items/{other}",
      "/Items/{id}/",
    ]) {
      expect(
        failed(
          selectUnblocked(input, [
            first,
            intent("alpha.unknown", r, "GET", path),
          ]),
        ),
      ).toMatchObject([
        { code: diagnostics.unknown, endpointId: "alpha.unknown" },
      ]);
    }
    expect(
      failed(
        selectUnblocked(input, [
          intent("alpha.unknown", "not-imported", "GET", "/Items/{id}"),
        ]),
      ),
    ).toMatchObject([{ code: diagnostics.unknown }]);
  });

  it("expects IDs, origin and metadata without interpreting transport, projection, or policy", () => {
    const [post] = catalogIntents;
    const authored = {
      ...post,
      execution: {
        mode: "proxy",
        method: "POST",
        path: "/api/frontspan/orders",
      },
      response: { kind: "data", mapping: { data: "" } },
      query: {
        kind: "mutation",
        invalidates: ["orders.list", "catalog.getItem"],
      },
    } as const;
    expect(
      selected(selectUnblocked(catalogOrder, [authored])).endpoints[
        authored.id
      ],
    ).toMatchObject({
      id: authored.id,
      execution: authored.execution,
      responseKind: "data",
      responseMapping: { data: "" },
      query: authored.query,
      policyRef: authored.policyRef,
    });
    const mapped = {
      ...authored,
      response: { kind: "data", mapping: { data: "/payload" } },
    } as const;
    expect(failed(selectUnblocked(catalogOrder, [mapped]))).toMatchObject([
      { code: diagnostics.unsupportedProjection },
    ]);
  });

  it("rejects ambiguous source identities and duplicate authored endpoint IDs atomically", () => {
    const c = catalogResource;
    const source = catalogOrder.sources[c]!;
    const key = operationId(c, "POST", "/orders");
    const duplicated: SourceCatalog = {
      ...catalogOrder,
      sources: {
        [c]: {
          ...source,
          operations: {
            ...source.operations,
            other: { ...source.operations[key]!, id: "other" },
          },
        },
      },
    };
    expect(failed(selectUnblocked(duplicated, catalogIntents))).toMatchObject([
      { code: diagnostics.ambiguous, endpointId: "orders.create" },
    ]);
    expect(
      failed(
        selectUnblocked(catalogOrder, [...catalogIntents, catalogIntents[0]]),
      ),
    ).toMatchObject([
      { code: diagnostics.duplicateEndpoint, endpointId: "orders.create" },
    ]);
  });

  it("does not let inconsistent operation IDs overwrite a valid selection", () => {
    const r = "id-collision";
    const get = operation(r, "GET", "/item");
    const post = operation(r, "POST", "/item");
    const input = catalog(r, [get, post], []);
    const source = input.sources[r]!;
    const malformed: SourceCatalog = {
      ...input,
      sources: {
        [r]: {
          ...source,
          operations: {
            ...source.operations,
            [post.id]: { ...post, id: get.id },
          },
        },
      },
    };
    const intents = [
      intent("item.get", r, "GET", "/item"),
      intent("item.create", r, "POST", "/item"),
    ];
    const expected = [
      {
        code: diagnostics.invalidCatalogId,
        endpointId: "item.create",
        origin: post.origin,
      },
    ];
    expect(failed(selectUnblocked(malformed, intents))).toMatchObject(expected);
    expect(failed(selectUnblocked(malformed, intents.reverse()))).toMatchObject(
      expected,
    );
  });

  it("requires a valid operation findings array even when nothing is selected", () => {
    const findingDiagnostic: Diagnostic = {
      phase: "normalize",
      severity: "warning",
      code: "IR_UNSUPPORTED_OPERATION",
      message: "Synthetic blocker.",
    };
    const forbiddenRows = [
      null,
      {},
      { diagnostic: findingDiagnostic },
      { operationId: "lookupItem", diagnostic: findingDiagnostic },
      {
        operationId: operationId(catalogResource, "GET", "/missing"),
        diagnostic: findingDiagnostic,
      },
      {
        operationId: operationId(catalogResource, "POST", "/orders"),
        diagnostic: {},
      },
      {
        operationId: operationId(catalogResource, "POST", "/orders"),
        diagnostic: { phase: "normalize", code: "IR_UNSUPPORTED_OPERATION" },
      },
      {
        operationId: operationId(catalogResource, "POST", "/orders"),
        diagnostic: {
          ...findingDiagnostic,
          code: "REF_UNRESOLVED",
          severity: "error",
        },
      },
    ];
    for (const args of [
      [catalogOrder, []],
      [catalogOrder, [], {}],
      ...forbiddenRows.map((row) => [catalogOrder, [], [row]]),
    ]) {
      expect(failed(Reflect.apply(select, undefined, args))).toMatchObject([
        { code: diagnostics.invalidCatalog },
      ]);
    }

    const source = catalogOrder.sources[catalogResource]!;
    const id = operationId(catalogResource, "POST", "/orders");
    const post = source.operations[id]!;
    for (const operations of [
      { ...source.operations, [id]: { ...post, id: "wrong-id" } },
      { ...source.operations, other: post },
    ]) {
      const inconsistent = {
        ...catalogOrder,
        sources: { [catalogResource]: { ...source, operations } },
      };
      expect(
        failed(
          select(
            inconsistent,
            [],
            [{ operationId: id, diagnostic: findingDiagnostic }],
          ),
        ),
      ).toMatchObject([{ code: diagnostics.invalidCatalog }]);
    }
  });

  it("blocks only the canonical ID when distinct Path Item aliases share the same Origin", () => {
    const r = "path-item-alias";
    const shared = origin(r, "/components/pathItems/SharedItems/get");
    const common = {
      origin: shared,
      operationId: "upstreamItems",
      responses: [{ status: "204", media: [], headers: {} }],
    };
    const list = operation(r, "GET", "/items", common);
    const preview = operation(r, "GET", "/items-preview", common);
    const listIntent = {
      ...intent("catalog.items", r, "GET", "/items"),
      response: { kind: "empty" },
    } as const;
    const previewIntent = {
      ...intent("catalog.preview", r, "GET", "/items-preview"),
      response: { kind: "empty" },
    } as const;
    expect(list.origin.pointer).toBe(aliases.sharedOperationPointer);
    expect(preview.origin).toBe(list.origin);
    expect(preview.id).toBe(aliases.blockedSelection.operationId);
    const finding: OperationFinding = {
      operationId: preview.id,
      diagnostic: {
        phase: "normalize",
        severity: "warning",
        code: "IR_UNSUPPORTED_OPERATION",
        origin: shared,
        message: "Synthetic deferred Path Item reference siblings.",
      },
    };
    const input = catalog(r, [list, preview], []);
    const ir = selected(select(input, [listIntent], [finding]));
    expect(Object.keys(ir.endpoints)).toEqual([aliases.allowedSelection.id]);
    expect(Object.keys(ir.sources[r]!.operations)).toEqual([
      aliases.allowedSelection.operationId,
    ]);
    const endpoint = ir.endpoints[listIntent.id]!;
    expect(endpoint.source.operationId).toBe(list.id);
    expect(endpoint.responseKind).toBe(aliases.allowedSelection.responseKind);
    expect(endpoint.success.map(({ status }) => status)).toEqual(
      aliases.allowedSelection.success,
    );
    for (const intents of [
      [previewIntent],
      [previewIntent, listIntent],
      [listIntent, previewIntent],
    ]) {
      expect(failed(select(input, intents, [finding]))).toMatchObject([
        { ...aliases.expectedFailure, origin: shared },
      ]);
    }
    expect(selected(select(input, [], [finding])).endpoints).toEqual({});
  });

  it("keeps diagnostic provenance optional and independent of the finding's association", () => {
    const r = "warnings";
    const post = operation(r, "POST", "/events");
    const get = operation(r, "GET", "/index");
    const postIntent = intent("events.create", r, "POST", "/events");
    const getIntent = intent("index.get", r, "GET", "/index");
    const diagnostic: Diagnostic = {
      phase: "normalize",
      severity: "warning",
      code: "IR_UNSUPPORTED_OPERATION",
      message: "Synthetic deferred callback.",
    };
    const nested = origin(r, "/paths/~1events/post/callbacks");
    const input = catalog(r, [post, get], []);
    const withoutOrigin = [{ operationId: post.id, diagnostic }];
    const withOrigin = [
      { operationId: post.id, diagnostic: { ...diagnostic, origin: nested } },
    ];
    expect(
      selected(select(input, [getIntent], withOrigin)).endpoints[getIntent.id],
    ).toBeDefined();
    expect(failed(select(input, [postIntent], withoutOrigin))).toMatchObject([
      {
        code: diagnostics.unsupportedOperation,
        origin: post.origin,
        endpointId: postIntent.id,
      },
    ]);
    expect(failed(select(input, [postIntent], withOrigin))).toMatchObject([
      {
        code: diagnostics.unsupportedOperation,
        origin: nested,
        endpointId: postIntent.id,
      },
    ]);
  });

  it("only diagnoses unsupported semantics reachable from a selected operation", () => {
    const { resourceId: r, allowedSelection, failingSelection } = deferred;
    const { code, pointer, ...expected } = deferred.expectedFailure;
    const unsupportedId = modelId(r, "Deferred");
    const allowed = operation(r, "POST", "/orders");
    const rejected = operation(r, "GET", "/internal/audit", {
      responses: [
        { status: "200", media: [media(unsupportedId)], headers: {} },
      ],
    });
    const opWithCallback = operation(r, "POST", "/events");
    const input = catalog(
      r,
      [opWithCallback, rejected, allowed],
      [
        node(r, "/components/schemas/Deferred", {
          types: ["string"],
          unsupported: [pointer],
        }),
      ],
    );
    const findings: OperationFinding[] = [
      {
        operationId: opWithCallback.id,
        diagnostic: {
          code: "IR_UNSUPPORTED_OPERATION",
          phase: "normalize",
          severity: "warning",
          origin: opWithCallback.origin,
          message: "Synthetic deferred callback.",
        },
      },
    ];
    const yes = intent(allowedSelection.id, r, "POST", "/orders");
    const no = intent(failingSelection.id, r, "GET", "/internal/audit");
    expect(selected(select(input, [yes], findings)).schemas).toEqual({});
    expect(failed(select(input, [yes, no], findings))).toMatchObject([
      {
        code,
        ...expected,
        schemaId: unsupportedId,
        origin: { resourceId: r, pointer },
      },
    ]);
    expect(
      failed(
        select(
          input,
          [intent("events.create", r, "POST", "/events")],
          findings,
        ),
      ),
    ).toMatchObject([
      {
        code: diagnostics.unsupportedOperation,
        endpointId: "events.create",
        origin: opWithCallback.origin,
      },
    ]);
  });

  it("rejects missing selected roots or nested refs and ignores broken unused refs", () => {
    const r = "missing";
    const outer = modelId(r, "Outer");
    const nested = modelId(r, "Nested");
    const read = operation(r, "GET", "/items", {
      responses: [
        {
          status: "200",
          media: [media(outer)],
          headers: { "X-Synthetic": "constructor" },
        },
      ],
    });
    const input = catalog(
      r,
      [read, operation(r, "GET", "/ok")],
      [node(r, "/components/schemas/Outer", { ref: nested })],
    );
    const ok = intent("items.ok", r, "GET", "/ok");
    expect(selected(selectUnblocked(input, [ok])).schemas).toEqual({});
    const bad = intent("items.read", r, "GET", "/items");
    const reported = failed(selectUnblocked(input, [ok, bad]));
    expect(reported).toMatchObject([
      {
        code: diagnostics.brokenSelectedRef,
        schemaId: nested,
        origin: { pointer: "/components/schemas/Outer" },
      },
      {
        code: diagnostics.brokenSelectedRef,
        schemaId: "constructor",
        origin: read.origin,
      },
    ]);
    expect(reported[1]?.origin).not.toBe(read.origin);
    expect(
      JSON.stringify(
        failed(selectUnblocked(reverseMapOrder(input), [bad, ok])),
      ),
    ).toBe(JSON.stringify(reported));
  });

  it("visits tuple edges but fails closed for deferred prefixItems semantics", () => {
    const r = "tuple";
    const tuple = modelId(r, "Tuple");
    const missing = modelId(r, "Slot");
    const read = operation(r, "GET", "/tuple", {
      responses: [{ status: "200", media: [media(tuple)], headers: {} }],
    });
    const input = catalog(
      r,
      [read],
      [node(r, "/components/schemas/Tuple", { prefixItems: [missing] })],
    );
    expect(
      failed(
        selectUnblocked(input, [intent("tuple.read", r, "GET", "/tuple")]),
      ),
    ).toMatchObject([
      { code: diagnostics.brokenSelectedRef, schemaId: missing },
      {
        code: diagnostics.unsupportedSchema,
        schemaId: tuple,
        origin: { pointer: "/components/schemas/Tuple/prefixItems" },
      },
    ]);
  });

  it("retains each media and composition edge without erasing directional requirements", () => {
    const r = "schema-edges";
    const id = (name: string) => modelId(r, name);
    const n = (name: string, fields: Omit<SchemaNode, "id" | "origin">) =>
      node(r, `/components/schemas/${name}`, fields);
    const models = [
      n("Envelope", { allOf: [id("Payload"), id("ChoiceEnvelope")] }),
      n("ChoiceEnvelope", {
        ref: id("Labels"),
        properties: { choice: id("Choice") },
      }),
      n("Payload", {
        required: ["serverId", "clientNote"],
        properties: { serverId: id("ServerId"), clientNote: id("ClientNote") },
      }),
      n("Labels", {
        types: ["object"],
        additionalProperties: id("Label"),
        properties: { entries: id("Entries") },
      }),
      n("Entries", { types: ["array"], items: id("Entry") }),
      n("Entry", { types: ["string"] }),
      n("Label", { anyOf: [id("Integer"), id("NullableString")] }),
      n("Choice", {
        oneOf: [id("Physical"), id("Digital")],
        discriminator: {
          property: "kind",
          mapping: { digital: id("DigitalAlias") },
        },
      }),
      n("DigitalAlias", { ref: id("Digital") }),
      n("Physical", { const: "physical" }),
      n("Digital", { const: "digital" }),
      n("ServerId", { readOnly: true, types: ["string"] }),
      n("ClientNote", { writeOnly: true, types: ["string"] }),
      n("Integer", { types: ["integer"] }),
      n("NullableString", { types: ["string", "null"] }),
      n("PlainText", { types: ["string"] }),
      n("Trace", { types: ["string"] }),
      n("Fallback", { booleanSchema: false }),
    ];
    const post = operation(r, "POST", "/directional", {
      request: {
        required: true,
        media: [
          media(id("Payload")),
          media(id("Fallback"), "application/vnd.synthetic+json"),
        ],
      },
      responses: [
        { status: "201", media: [media(id("Envelope"))], headers: {} },
        {
          status: "2XX",
          media: [media(id("Envelope")), media(id("PlainText"), "text/plain")],
          headers: {},
        },
        {
          status: "default",
          media: [media(undefined, "application/octet-stream")],
          headers: { "X-Trace": id("Trace") },
        },
      ],
    });
    const selection = intent("orders.directional", r, "POST", "/directional");
    const ir = selected(
      selectUnblocked(catalog(r, [post], models), [selection]),
    );
    const endpoint = ir.endpoints[edges.selected.id]!;
    expect(endpoint.success.map(({ status }) => status)).toEqual(edges.success);
    expect(endpoint.errors.map(({ status }) => status)).toEqual(edges.errors);
    expect(
      endpoint.success[1]!.media.map(({ contentType }) => contentType),
    ).toEqual(edges.rangeMedia);
    expect(Object.keys(endpoint.errors[0]!.headers)).toEqual(
      edges.errorHeaders,
    );
    expect(endpoint.errors[0]!.media).toEqual([
      { contentType: "application/octet-stream" },
    ]);
    expect(endpoint.request).toEqual(post.request);
    expect(Object.keys(ir.schemas)).toEqual(models.map(({ id }) => id).sort());
    const get = (name: string) => ir.schemas[id(name)]!;
    expect(get("Payload").required).toEqual(edges.required);
    for (const [name, keyword] of Object.entries(edges.directionalProperties)) {
      expect(ir.schemas[get("Payload").properties![name]!]).toHaveProperty(
        keyword,
        true,
      );
    }
    expect(get("Envelope").allOf).toEqual([
      id("Payload"),
      id("ChoiceEnvelope"),
    ]);
    expect(get("Envelope").allOf).toHaveLength(
      edges.composition.Envelope.allOfCount,
    );
    expect(get("Choice").oneOf).toEqual(edges.composition.Choice.oneOf.map(id));
    expect(get("Choice").discriminator?.mapping).toEqual({
      digital: id("DigitalAlias"),
    });
    expect(get("DigitalAlias").ref).toBe(
      id(edges.composition.Choice.discriminator.digital),
    );
    expect(get("Label").anyOf?.map((key) => ir.schemas[key]!.types)).toEqual(
      edges.composition.Label.anyOfTypes,
    );
  });

  it("returns canonical detached data and stable diagnostics without changing either input", () => {
    const input = freeze(structuredClone(catalogOrder));
    const intents = freeze(structuredClone(catalogIntents));
    const first = selected(selectUnblocked(input, intents));
    const second = selected(
      selectUnblocked(reverseMapOrder(input), [...intents].reverse()),
    );
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(input).toEqual(catalogOrder);
    expect(intents).toEqual(catalogIntents);
    expect(
      first.schemas[modelId(catalogResource, "Category")]?.properties,
    ).not.toBe(input.schemas[modelId(catalogResource, "Category")]?.properties);
    const missing = [
      intent("orders.unknown", "z", "GET", "/Z"),
      intent("catalog.unknown", "a", "GET", "/A"),
    ];
    expect(JSON.stringify(failed(selectUnblocked(input, missing)))).toBe(
      JSON.stringify(failed(selectUnblocked(input, [...missing].reverse()))),
    );
    expect(
      failed(selectUnblocked(input, missing)).map(
        ({ endpointId }) => endpointId,
      ),
    ).toEqual(["catalog.unknown", "orders.unknown"]);
  });

  it("keeps own schema-property keys as data and never walks inherited keys", () => {
    const r = "own-keys";
    const parent = modelId(r, "Parent");
    const child = modelId(r, "Child");
    const read = operation(r, "GET", "/own", {
      responses: [{ status: "200", media: [media(parent)], headers: {} }],
    });
    const input = catalog(
      r,
      [read],
      [
        node(r, "/components/schemas/Parent", {
          properties: Object.fromEntries([["__proto__", child]]),
        }),
        node(r, "/components/schemas/Child", { booleanSchema: true }),
      ],
    );
    const ir = selected(
      selectUnblocked(input, [intent("own.read", r, "GET", "/own")]),
    );
    expect(Object.getPrototypeOf(ir.schemas[parent]!.properties)).toBe(
      Object.prototype,
    );
    expect(
      Object.getOwnPropertyDescriptor(
        ir.schemas[parent]!.properties,
        "__proto__",
      )?.value,
    ).toBe(child);
    expect(ir.schemas[child]?.booleanSchema).toBe(true);
  });

  it("walks a deep cyclic graph without recursively expanding IDs", () => {
    const r = "deep";
    const count = 15_000;
    const name = (n: number) => `N${n}`;
    const id = (n: number) => modelId(r, name(n));
    const models = Array.from({ length: count }, (_, i) =>
      node(r, `/components/schemas/${name(i)}`, { ref: id((i + 1) % count) }),
    );
    const read = operation(r, "GET", "/deep", {
      responses: [{ status: "200", media: [media(id(0))], headers: {} }],
    });
    const result = selected(
      selectUnblocked(catalog(r, [read], models), [
        intent("deep.read", r, "GET", "/deep"),
      ]),
    );
    expect(Object.keys(result.schemas)).toHaveLength(count);
    expect(result.schemas[id(count - 1)]?.ref).toBe(id(0));
    expect(() => JSON.stringify(result)).not.toThrow();
  });
});
