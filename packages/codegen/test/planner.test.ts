import type { ContractIR, ExposedContract, SchemaNode } from "@frontspan/core";
import { describe, expect, it } from "vitest";
import type {
  GenerationInput,
  Outcome,
  ResolvedPlan,
} from "../src/internal/contracts.js";
import { planGeneration } from "../src/plan/index.js";

const generatedRoot = "src/generated";
const origin = {
  resourceId: "catalog",
  documentId: "contract",
  pointer: "",
  sourceVersion: "2.0",
};

function schema(id: string, fields: Partial<SchemaNode> = {}): SchemaNode {
  return {
    id,
    origin: { ...origin, pointer: `/definitions/${id}` },
    ...fields,
  };
}

function endpoint(
  id: string,
  domain: string,
  name: string,
  response: string,
): ExposedContract {
  return {
    id,
    domain,
    name,
    source: {
      resourceId: "catalog",
      operationId: "upstream annotation is irrelevant",
    },
    execution: { mode: "direct" },
    parameters: [],
    success: [
      {
        status: "200",
        headers: {},
        media: [{ contentType: "application/json", schema: response }],
      },
    ],
    errors: [],
    responseKind: "data",
    query: { kind: "none" },
    policyRef: "runtime-policy",
  };
}

function input(): GenerationInput {
  const ir: ContractIR = {
    irVersion: 1,
    endpoints: {
      "goods.list": endpoint("goods.list", "goods", "listGoods", "Shelf"),
      "purchase-orders.create": endpoint(
        "purchase-orders.create",
        "purchase-orders",
        "createOrder",
        "Receipt",
      ),
    },
    schemas: {
      Shelf: schema("Shelf", {
        types: ["object", "null"],
        properties: { tree: "Category", label: "Text" },
        required: ["tree", "label"],
      }),
      Category: schema("Category", {
        properties: { self: "Category", member: "Member" },
      }),
      Member: schema("Member", { ref: "Category" }),
      Text: schema("Text", { types: ["string"], enum: ["first", "second"] }),
      Receipt: schema("Receipt", { ref: "Member" }),
      Audit: schema("Audit", {
        ref: "unused-missing",
        unsupported: ["sensitive internal annotation"],
      }),
    },
    sources: {
      catalog: {
        id: "catalog",
        resourceId: "catalog",
        kind: "openapi",
        version: "2.0",
        documentDigest: "not part of output",
        securitySchemes: {},
        operations: {},
      },
    },
  };
  return { ir, generatedRoot };
}

function success(result: Outcome<ResolvedPlan>): ResolvedPlan {
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result.value;
}

function expectFailure(result: Outcome<ResolvedPlan>, code: string) {
  expect(result).not.toHaveProperty("value");
  expect(result).toMatchObject({
    ok: false,
    diagnostics: expect.arrayContaining([
      {
        code,
        phase: "generate",
        severity: "error",
        message: expect.any(String),
      },
    ]),
  });
}

function reverseMap<T>(data: Record<string, T>) {
  return Object.fromEntries(Object.entries(data).reverse());
}

function freeze(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  Object.values(value).forEach(freeze);
  Object.freeze(value);
}

const path = (relative: string) => `${generatedRoot}/${relative}`;

describe("deterministic selected-IR generation planning", () => {
  it("allocates sorted owners, aliases and direct dependencies, keeping recursive groups intact", () => {
    const selected = input();
    freeze(selected);
    const plan = success(planGeneration(selected));
    expect(plan.inputDigest).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect(plan.artifacts.map(({ path }) => path)).toEqual(
      [
        "goods/index.ts",
        "goods/types.ts",
        "index.ts",
        "purchase-orders/index.ts",
        "purchase-orders/types.ts",
        "shared/index.ts",
        "shared/types.ts",
      ].map(path),
    );
    expect(
      plan.artifacts.find((a) => a.path === path("shared/types.ts")),
    ).toEqual({
      path: path("shared/types.ts"),
      kind: "types",
      owners: [
        ["schema", "Category"],
        ["schema", "Member"],
      ],
      dependencies: [],
    });
    expect(
      plan.artifacts.find((a) => a.path === path("goods/types.ts")),
    ).toMatchObject({
      owners: [
        ["endpoint", "goods.list"],
        ["schema", "Shelf"],
        ["schema", "Text"],
      ],
      dependencies: [path("shared/types.ts")],
    });
    expect(
      plan.artifacts.find((a) => a.path === path("index.ts"))?.dependencies,
    ).toEqual(
      ["goods/index.ts", "purchase-orders/index.ts", "shared/index.ts"].map(
        path,
      ),
    );
    expect(plan.symbols.map(({ exportName }) => exportName)).toEqual([
      "ListGoodsData",
      "ListGoodsInput",
      "Shelf",
      "Text",
      "goods",
      "purchaseOrders",
      "shared",
      "CreateOrderData",
      "CreateOrderInput",
      "Receipt",
      "Category",
      "Member",
    ]);
    expect(JSON.stringify(plan)).not.toMatch(
      /Audit|upstream annotation|runtime-policy/u,
    );
  });

  it("consolidates a previously shared recursive group under its only selected domain", () => {
    const selected = input();
    delete selected.ir.endpoints["purchase-orders.create"];
    const plan = success(planGeneration(selected));
    expect(
      plan.symbols
        .filter(({ exportName }) => ["Category", "Member"].includes(exportName))
        .map(({ path }) => path),
    ).toEqual([path("goods/types.ts"), path("goods/types.ts")]);
    expect(plan.artifacts.map(({ path }) => path)).toEqual(
      ["goods/index.ts", "goods/types.ts", "index.ts"].map(path),
    );
  });

  it("includes schemas from grouped parameters, request, error bodies and headers, and follows every schema edge", () => {
    const { ir } = input();
    const root = ir.endpoints["goods.list"];
    root.parameters = [
      {
        in: "header",
        name: "X-Meta",
        required: false,
        schema: "Meta",
        origin,
        style: "simple",
        explode: false,
        allowReserved: false,
      },
    ];
    root.request = {
      required: true,
      media: [{ contentType: "application/json", schema: "Body" }],
    };
    root.errors = [
      {
        status: "400",
        media: [{ contentType: "application/json", schema: "Problem" }],
        headers: { "X-Trace": "Trace" },
      },
    ];
    Object.assign(ir.schemas, {
      Meta: schema("Meta", { items: "Item" }),
      Body: schema("Body", {
        additionalProperties: "Value",
        allOf: ["Base"],
        anyOf: ["Alternative"],
        oneOf: ["Choice"],
        discriminator: { property: "type", mapping: { known: "Variant" } },
      }),
      ...Object.fromEntries(
        [
          "Problem",
          "Trace",
          "Item",
          "Value",
          "Base",
          "Alternative",
          "Choice",
          "Variant",
        ].map((id) => [id, schema(id)]),
      ),
    });
    const plan = success(planGeneration({ ir, generatedRoot }));
    expect(
      plan.symbols
        .filter(
          ({ role, path }) =>
            role === "model" && path.endsWith("/goods/types.ts"),
        )
        .map(({ exportName }) => exportName),
    ).toEqual([
      "Alternative",
      "Base",
      "Body",
      "Choice",
      "Item",
      "Meta",
      "Problem",
      "Shelf",
      "Text",
      "Trace",
      "Value",
      "Variant",
    ]);
  });

  it("hashes selected semantic inputs, not map insertion order, semantic-set order or source/profile data", () => {
    const first = input();
    const second = input();
    const shelf = second.ir.schemas.Shelf;
    shelf.required?.reverse();
    shelf.types?.reverse();
    second.ir.schemas.Text.enum?.reverse();
    shelf.properties = reverseMap(shelf.properties!);
    second.ir.sources.catalog.documentDigest = "irrelevant re-encoding";
    second.ir.endpoints["goods.list"].policyRef = "unrelated-runtime-profile";
    second.ir.schemas.Audit.description = "unrelated uncatalogued content";
    const reordered = {
      ...second,
      ir: {
        ...second.ir,
        endpoints: reverseMap(second.ir.endpoints),
        schemas: reverseMap(second.ir.schemas),
      },
    };
    expect(planGeneration(reordered)).toEqual(planGeneration(first));
    shelf.description = "This generation annotation is relevant";
    expect(success(planGeneration(reordered)).inputDigest).not.toBe(
      success(planGeneration(first)).inputDigest,
    );
  });

  it("hashes grouped parameters by location and name rather than declaration order", () => {
    const selected = input();
    const endpoint = selected.ir.endpoints["goods.list"];
    endpoint.parameters = ["filter", "limit"].map((name) => ({
      in: "query",
      name,
      required: false,
      schema: "Text",
      origin,
      style: "form",
      explode: true,
      allowReserved: false,
    }));
    const original = success(planGeneration(selected));
    endpoint.parameters.reverse();
    expect(planGeneration(selected)).toMatchObject({
      ok: true,
      value: original,
    });
    endpoint.parameters[0].required = true;
    expect(success(planGeneration(selected)).inputDigest).not.toBe(
      original.inputDigest,
    );
  });

  it("retains meaningful array order in schema and literal values", () => {
    const selected = input();
    const shelf = selected.ir.schemas.Shelf;
    shelf.allOf = ["Text", "Category"];
    shelf.enum = [[1, 2]];
    const baseline = success(planGeneration(selected)).inputDigest;
    shelf.allOf.reverse();
    const reorderedComposition = success(planGeneration(selected)).inputDigest;
    expect(reorderedComposition).not.toBe(baseline);
    shelf.enum = [[2, 1]];
    expect(success(planGeneration(selected)).inputDigest).not.toBe(
      reorderedComposition,
    );
  });

  it("inlines acyclic anonymous nodes and allocates only anonymous cycles not already broken by named bindings", () => {
    const selected = input();
    const { schemas, endpoints } = selected.ir;
    schemas.Shelf.properties!.tree = "entry";
    schemas.Category.properties!.self = "wrapper";
    endpoints["purchase-orders.create"].success[0].media[0].schema = "entry";
    const inline = (id: string, fields: Partial<SchemaNode>) =>
      schema(id, {
        origin: { ...origin, pointer: `/paths/~1tree/${id}` },
        ...fields,
      });
    schemas.entry = inline("entry", {
      ref: "category-ref",
      allOf: ["anonymous-a"],
    });
    schemas["category-ref"] = inline("category-ref", { ref: "Category" });
    schemas.wrapper = inline("wrapper", {
      items: "Category",
      types: ["array"],
    });
    schemas["anonymous-a"] = inline("anonymous-a", {
      properties: { next: "anonymous-b" },
    });
    schemas["anonymous-b"] = inline("anonymous-b", {
      properties: { prev: "anonymous-a" },
    });
    const plan = success(planGeneration(selected));
    expect(
      plan.symbols
        .filter(({ role }) => role === "model")
        .map(({ exportName }) => exportName),
    ).toEqual([
      "Shelf",
      "Text",
      "Category",
      "InlinePathsTreeAnonymousA",
      "InlinePathsTreeAnonymousB",
      "Member",
    ]);
    expect(
      plan.artifacts
        .filter((a) => a.kind === "types")
        .map((a) => a.dependencies),
    ).toEqual([[path("shared/types.ts")], [path("shared/types.ts")], []]);
  });

  it("omits all output when there are no endpoints and does not inspect the catalog", () => {
    const selected = input();
    const plan = success(
      planGeneration({
        ...selected,
        ir: {
          ...selected.ir,
          endpoints: {},
          schemas: { Audit: selected.ir.schemas.Audit },
        },
      }),
    );
    expect(plan).toMatchObject({ artifacts: [], symbols: [] });
  });

  it.each([
    "",
    ".",
    "src/../elsewhere",
    "/etc/synthetic",
    "C:/root",
    "src\\generated",
    "src/CON.txt",
    "src/NUL .txt",
    "src/AUX  .ext",
    "src/.git/out",
    "node_modules/output",
    "Frontspan",
    "frontspan/contracts/output",
    "src/ending.",
  ])("rejects an unsafe or protected root (%s)", (generatedRoot) => {
    expectFailure(
      planGeneration({ ...input(), generatedRoot }),
      "GEN_INVALID_ROOT",
    );
  });

  it.each(["shared", "index", "default", "con", "../escape"])(
    "rejects reserved or unsafe domain (%s)",
    (domain) => {
      const selected = input();
      selected.ir.endpoints["goods.list"].domain = domain;
      expectFailure(planGeneration(selected), "GEN_DOMAIN_NAME");
    },
  );

  it("enforces portable component length in UTF-8 bytes", () => {
    const selected = input();
    const boundary = `src/a${"é".repeat(127)}`;
    expect(planGeneration({ ...selected, generatedRoot: boundary }).ok).toBe(
      true,
    );
    expectFailure(
      planGeneration({ ...selected, generatedRoot: `${boundary}b` }),
      "GEN_INVALID_ROOT",
    );
  });

  it("reports both case-folded domain path clashes and normalized namespace collisions", () => {
    const selected = input();
    const order = selected.ir.endpoints["purchase-orders.create"];
    const goods = selected.ir.endpoints["goods.list"];
    order.domain = "Goods";
    expectFailure(planGeneration(selected), "GEN_PATH_COLLISION");
    goods.domain = "goods1";
    order.domain = "goods-1";
    expectFailure(planGeneration(selected), "GEN_SYMBOL_COLLISION");
  });

  it("rejects collisions across endpoint aliases and models, and across direct imports and local symbols", () => {
    const selected = input();
    const shelf = selected.ir.schemas.Shelf;
    shelf.origin.pointer = "/definitions/list-goods-data";
    expectFailure(planGeneration(selected), "GEN_SYMBOL_COLLISION");
    shelf.origin.pointer = "/definitions/category";
    expectFailure(planGeneration(selected), "GEN_IMPORT_COLLISION");
  });

  it("rejects inconsistent IDs, missing or unsupported references, and noncanonical data without raw text", () => {
    const selected = input();
    const shelf = selected.ir.schemas.Shelf;
    shelf.id = "mismatched";
    shelf.properties!.tree = "/synthetic/private/file?secret=fixture-token";
    const result = planGeneration(selected);
    expectFailure(result, "GEN_SCHEMA_ID");
    expectFailure(result, "GEN_SCHEMA_MISSING");
    expect(result.diagnostics.map(({ code }) => code)).toEqual([
      "GEN_SCHEMA_ID",
      "GEN_SCHEMA_MISSING",
    ]);
    expect(JSON.stringify(result)).not.toMatch(/private|fixture-token/u);
    shelf.id = "Shelf";
    shelf.properties!.tree = "Audit";
    expectFailure(planGeneration(selected), "GEN_UNSUPPORTED_SCHEMA");
    shelf.properties!.tree = "Category";
    shelf.enum = [Infinity];
    expectFailure(planGeneration(selected), "GEN_INVALID_INPUT");
  });
});
