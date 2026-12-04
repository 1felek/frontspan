// B's hand-authored selected IR and matching plan for the type emitter's unit
// controls. This is not C's independent oracle and not a second planner: it
// mirrors what the #55 contract says a planner hands to the emitter.
import type {
  ContractIR,
  ExposedContract,
  Origin,
  Parameter,
  SchemaNode,
} from "@frontspan/core";
import type {
  GenerationInput,
  Owner,
  PlannedArtifact,
  PlannedSymbol,
  ResolvedPlan,
} from "../../src/internal/contracts.js";

export const resourceId = "shop";
const documentId = "shop.json";
export const root = "src/generated";

export const sid = (pointer: string) =>
  JSON.stringify([resourceId, documentId, pointer]);
const origin = (pointer: string): Origin => ({
  resourceId,
  documentId,
  pointer,
  sourceVersion: "2.0",
});

type Fields = Omit<SchemaNode, "id" | "origin">;
export const node = (pointer: string, fields: Fields = {}): SchemaNode => ({
  id: sid(pointer),
  origin: origin(pointer),
  ...fields,
});

export const def = (name: string) => `/definitions/${name}`;
const prop = (owner: string, name: string) => `${owner}/properties/${name}`;

function schemas(...nodes: SchemaNode[]): Record<string, SchemaNode> {
  return Object.fromEntries(nodes.map((entry) => [entry.id, entry]));
}

const item = def("CatalogItem");
const category = def("Category");
const orderRequest = def("OrderRequest");
const order = def("Order");
const getItem = "/paths/~1catalog~1items~1{itemId}/get";
const createOrder = "/paths/~1orders/post";
const cancelOrder = "/paths/~1orders~1{orderId}/delete";

export const ids = {
  item: sid(item),
  category: sid(category),
  orderRequest: sid(orderRequest),
  order: sid(order),
  problem: sid(def("Problem")),
  audit: sid(def("AuditRecord")),
  itemCategory: sid(prop(item, "category")),
  itemStatus: sid(prop(item, "status")),
  itemPrice: sid(prop(item, "price")),
  orderNote: sid(prop(order, "note")),
  getItemResponse: sid(`${getItem}/responses/200/schema`),
  createOrderBody: sid(`${createOrder}/parameters/0/schema`),
};

function parameter(
  operation: string,
  index: number,
  name: string,
  location: Parameter["in"],
  required: boolean,
): Parameter {
  return {
    name,
    in: location,
    required,
    schema: sid(`${operation}/parameters/${index}`),
    style: location === "query" ? "form" : "simple",
    explode: location === "query",
    allowReserved: false,
    origin: origin(`${operation}/parameters/${index}`),
  };
}

const json = (pointer: string) => [
  { contentType: "application/json", schema: sid(pointer) },
];

function endpoint(
  fields: Pick<ExposedContract, "id" | "domain" | "name"> &
    Partial<ExposedContract>,
  method: "GET" | "POST" | "DELETE",
  path: string,
): ExposedContract {
  return {
    source: {
      resourceId,
      operationId: JSON.stringify([resourceId, method, path]),
    },
    execution: { mode: "direct" },
    parameters: [],
    success: [],
    errors: [],
    responseKind: "data",
    query: { kind: method === "GET" ? "query" : "mutation" },
    policyRef: "default",
    ...fields,
  };
}

/** Two domains sharing a mutually recursive catalog group, plus an unselected audit model. */
export function syntheticIR(): ContractIR {
  return {
    irVersion: 1,
    sources: {},
    schemas: schemas(
      node(item, {
        types: ["object"],
        description:
          "A catalog entry. */ export const injected = true; /*\nSecond line.",
        required: ["id", "name", "price"],
        properties: {
          id: sid(prop(item, "id")),
          name: sid(prop(item, "name")),
          price: sid(prop(item, "price")),
          discount: sid(prop(item, "discount")),
          category: sid(prop(item, "category")),
          status: sid(prop(item, "status")),
          tags: sid(prop(item, "tags")),
        },
      }),
      node(prop(item, "id"), {
        types: ["string"],
        description: "Stable item identifier.",
      }),
      node(prop(item, "name"), { types: ["string"] }),
      node(prop(item, "price"), { types: ["null", "number"] }),
      node(prop(item, "discount"), { types: ["null", "number"] }),
      node(prop(item, "category"), { ref: sid(category) }),
      node(prop(item, "status"), {
        types: ["string"],
        enum: ["retired", "active"],
      }),
      node(prop(item, "tags"), {
        types: ["array"],
        items: sid(`${prop(item, "tags")}/items`),
      }),
      node(`${prop(item, "tags")}/items`, { types: ["string"] }),
      node(category, {
        types: ["object"],
        required: ["id"],
        properties: {
          id: sid(prop(category, "id")),
          children: sid(prop(category, "children")),
          featured: sid(prop(category, "featured")),
        },
      }),
      node(prop(category, "id"), { types: ["string"] }),
      node(prop(category, "children"), {
        types: ["array"],
        items: sid(`${prop(category, "children")}/items`),
      }),
      node(`${prop(category, "children")}/items`, { ref: sid(category) }),
      node(prop(category, "featured"), { ref: sid(item) }),
      node(orderRequest, {
        types: ["object"],
        required: ["item", "quantity"],
        properties: {
          item: sid(prop(orderRequest, "item")),
          quantity: sid(prop(orderRequest, "quantity")),
          note: sid(prop(orderRequest, "note")),
        },
      }),
      node(prop(orderRequest, "item"), { ref: sid(item) }),
      node(prop(orderRequest, "quantity"), { types: ["integer"] }),
      node(prop(orderRequest, "note"), { types: ["null", "string"] }),
      node(order, {
        types: ["object"],
        required: ["id", "item", "note"],
        properties: {
          id: sid(prop(order, "id")),
          item: sid(prop(order, "item")),
          note: sid(prop(order, "note")),
          metadata: sid(prop(order, "metadata")),
        },
      }),
      node(prop(order, "id"), { types: ["string"] }),
      node(prop(order, "item"), { ref: sid(item) }),
      node(prop(order, "note"), { types: ["null", "string"] }),
      node(prop(order, "metadata"), {
        types: ["object"],
        additionalProperties: sid(
          `${prop(order, "metadata")}/additionalProperties`,
        ),
      }),
      node(`${prop(order, "metadata")}/additionalProperties`, {
        types: ["string"],
      }),
      node(def("Problem"), {
        types: ["object"],
        required: ["message"],
        properties: { message: sid(prop(def("Problem"), "message")) },
      }),
      node(prop(def("Problem"), "message"), { types: ["string"] }),
      node(def("AuditRecord"), {
        types: ["object"],
        required: ["sequence"],
        properties: { sequence: sid(prop(def("AuditRecord"), "sequence")) },
      }),
      node(prop(def("AuditRecord"), "sequence"), { types: ["integer"] }),
      node(`${getItem}/parameters/0`, { types: ["string"] }),
      node(`${getItem}/parameters/1`, {
        types: ["array"],
        items: sid(`${getItem}/parameters/1/items`),
      }),
      node(`${getItem}/parameters/1/items`, {
        types: ["string"],
        enum: ["featured", "category"],
      }),
      node(`${getItem}/parameters/2`, { types: ["string"] }),
      node(`${getItem}/responses/200/schema`, { ref: sid(item) }),
      node(`${getItem}/responses/404/schema`, { ref: sid(def("Problem")) }),
      node(`${createOrder}/parameters/0/schema`, { ref: sid(orderRequest) }),
      node(`${createOrder}/responses/201/schema`, { ref: sid(order) }),
      node(`${createOrder}/responses/400/schema`, {
        ref: sid(def("Problem")),
      }),
      node(`${cancelOrder}/parameters/0`, { types: ["string"] }),
    ),
    endpoints: {
      "catalog.getItem": endpoint(
        {
          id: "catalog.getItem",
          domain: "catalog",
          name: "getItem",
          parameters: [
            parameter(getItem, 0, "itemId", "path", true),
            parameter(getItem, 1, "expand", "query", false),
            parameter(getItem, 2, "X-Request-Id", "header", false),
          ],
          success: [
            {
              status: "200",
              media: json(`${getItem}/responses/200/schema`),
              headers: {},
            },
          ],
          errors: [
            {
              status: "404",
              media: json(`${getItem}/responses/404/schema`),
              headers: {},
            },
          ],
        },
        "GET",
        "/catalog/items/{itemId}",
      ),
      "orders.create": endpoint(
        {
          id: "orders.create",
          domain: "orders",
          name: "createOrder",
          request: {
            required: true,
            media: json(`${createOrder}/parameters/0/schema`),
          },
          success: [
            {
              status: "201",
              media: json(`${createOrder}/responses/201/schema`),
              headers: {},
            },
          ],
          errors: [
            {
              status: "400",
              media: json(`${createOrder}/responses/400/schema`),
              headers: {},
            },
          ],
        },
        "POST",
        "/orders",
      ),
      "orders.cancel": endpoint(
        {
          id: "orders.cancel",
          domain: "orders",
          name: "cancelOrder",
          parameters: [parameter(cancelOrder, 0, "orderId", "path", true)],
          success: [{ status: "204", media: [], headers: {} }],
          responseKind: "empty",
        },
        "DELETE",
        "/orders/{orderId}",
      ),
    },
  };
}

export const at = (relative: string) => `${root}/${relative}`;

export function artifact(
  relative: string,
  kind: PlannedArtifact["kind"],
  owners: Owner[],
  dependencies: string[] = [],
): PlannedArtifact {
  return {
    path: at(relative),
    kind,
    owners,
    dependencies: dependencies.map(at),
  };
}

export function symbol(
  owner: Owner,
  role: PlannedSymbol["role"],
  exportName: string,
  relative: string,
): PlannedSymbol {
  return { owner, role, exportName, path: at(relative) };
}

/** The plan a #55 planner would hand over for {@link syntheticIR}. */
export function syntheticPlan(): ResolvedPlan {
  return {
    planVersion: 1,
    inputDigest: `sha256:${"0".repeat(64)}`,
    artifacts: [
      artifact(
        "catalog/index.ts",
        "barrel",
        [["domain", "catalog"]],
        ["catalog/types.ts"],
      ),
      artifact(
        "catalog/types.ts",
        "types",
        [["endpoint", "catalog.getItem"]],
        ["shared/types.ts"],
      ),
      artifact(
        "index.ts",
        "barrel",
        [],
        ["catalog/index.ts", "orders/index.ts", "shared/index.ts"],
      ),
      artifact(
        "orders/index.ts",
        "barrel",
        [["domain", "orders"]],
        ["orders/types.ts"],
      ),
      artifact(
        "orders/types.ts",
        "types",
        [
          ["endpoint", "orders.cancel"],
          ["endpoint", "orders.create"],
          ["schema", ids.order],
          ["schema", ids.orderRequest],
        ],
        ["shared/types.ts"],
      ),
      artifact(
        "shared/index.ts",
        "barrel",
        [["domain", "shared"]],
        ["shared/types.ts"],
      ),
      artifact("shared/types.ts", "types", [
        ["schema", ids.item],
        ["schema", ids.category],
      ]),
    ],
    symbols: [
      symbol(["schema", ids.item], "model", "CatalogItem", "shared/types.ts"),
      symbol(["schema", ids.category], "model", "Category", "shared/types.ts"),
      symbol(
        ["schema", ids.orderRequest],
        "model",
        "OrderRequest",
        "orders/types.ts",
      ),
      symbol(["schema", ids.order], "model", "Order", "orders/types.ts"),
      symbol(
        ["endpoint", "catalog.getItem"],
        "input",
        "GetItemInput",
        "catalog/types.ts",
      ),
      symbol(
        ["endpoint", "catalog.getItem"],
        "data",
        "GetItemData",
        "catalog/types.ts",
      ),
      symbol(
        ["endpoint", "orders.create"],
        "input",
        "CreateOrderInput",
        "orders/types.ts",
      ),
      symbol(
        ["endpoint", "orders.create"],
        "data",
        "CreateOrderData",
        "orders/types.ts",
      ),
      symbol(
        ["endpoint", "orders.cancel"],
        "input",
        "CancelOrderInput",
        "orders/types.ts",
      ),
      symbol(
        ["endpoint", "orders.cancel"],
        "data",
        "CancelOrderData",
        "orders/types.ts",
      ),
      symbol(["domain", "catalog"], "namespace", "catalog", "index.ts"),
      symbol(["domain", "orders"], "namespace", "orders", "index.ts"),
      symbol(["domain", "shared"], "namespace", "shared", "index.ts"),
    ],
  };
}

export function syntheticInput(
  ir: ContractIR = syntheticIR(),
): GenerationInput {
  return { ir, generatedRoot: root };
}

export const probePath = "/paths/~1probe/get/responses/200/schema";

/**
 * A one-endpoint IR whose 200 body is `#/definitions/Probe`. `models` maps
 * definition names to planned export names, all placed in `probe/types.ts`.
 */
export function probe(
  nodes: SchemaNode[],
  models: Record<string, string> = { Probe: "Probe" },
  endpointFields: Partial<ExposedContract> = {},
): { input: GenerationInput; plan: ResolvedPlan } {
  const ir: ContractIR = {
    irVersion: 1,
    sources: {},
    schemas: schemas(node(probePath, { ref: sid(def("Probe")) }), ...nodes),
    endpoints: {
      "probe.get": endpoint(
        {
          id: "probe.get",
          domain: "probe",
          name: "getProbe",
          success: [{ status: "200", media: json(probePath), headers: {} }],
          ...endpointFields,
        },
        "GET",
        "/probe",
      ),
    },
  };
  const plan: ResolvedPlan = {
    planVersion: 1,
    inputDigest: `sha256:${"1".repeat(64)}`,
    artifacts: [
      artifact("probe/types.ts", "types", [
        ["endpoint", "probe.get"],
        ...Object.keys(models).map((name): Owner => ["schema", sid(def(name))]),
      ]),
    ],
    symbols: [
      ...Object.entries(models).map(([name, exportName]) =>
        symbol(
          ["schema", sid(def(name))],
          "model",
          exportName,
          "probe/types.ts",
        ),
      ),
      symbol(
        ["endpoint", "probe.get"],
        "input",
        "GetProbeInput",
        "probe/types.ts",
      ),
      symbol(
        ["endpoint", "probe.get"],
        "data",
        "GetProbeData",
        "probe/types.ts",
      ),
    ],
  };
  return { input: { ir, generatedRoot: root }, plan };
}

const bmp = (code: number) => String.fromCharCode(code);

/** Hostile names, values and documentation that must stay inert in output. */
export const hostile = {
  keys: [
    "a b",
    'quote"d',
    "back\\slash",
    "__proto__",
    "constructor",
    "default",
    "123",
    "valid_$name",
    `line${bmp(0x2028)}separator`,
    `rtl${bmp(0x202e)}override`,
    "*/ export const injected = 1; /*",
  ],
  values: [
    'say "hi"',
    "back\\slash",
    "new\nline",
    "${template}",
    "*/",
    `bidi${bmp(0x2066)}isolate`,
    `zero${bmp(0x200b)}width`,
  ],
  description: [
    "Ends early */ export const injected = 1; /* trailing",
    `Windows\r\nline and ${bmp(0x2029)} paragraph`,
    `Hidden ${bmp(0x202e)} override and lone ${bmp(0xd800)} surrogate`,
    `Control ${bmp(0x07)} bell`,
  ].join("\n"),
};

/** Probe nodes exercising {@link hostile} keys, enum values and docs. */
export function hostileProbe() {
  const base = def("Probe");
  const properties: Record<string, string> = {};
  const nodes: SchemaNode[] = [];
  hostile.keys.forEach((key, index) => {
    const pointer = `${base}/properties/${index}`;
    // Own data properties, including "__proto__", without touching prototypes.
    Object.defineProperty(properties, key, {
      value: sid(pointer),
      enumerable: true,
      writable: true,
      configurable: true,
    });
    nodes.push(
      node(pointer, {
        types: ["string"],
        enum: hostile.values,
        description: hostile.description,
      }),
    );
  });
  return probe([
    node(base, {
      types: ["object"],
      description: hostile.description,
      required: [...hostile.keys],
      properties,
    }),
    ...nodes,
  ]);
}

/** One model per supported construct, for compiling every emitted form. */
export function semanticProbe() {
  const base = def("Probe");
  const field = (name: string) => sid(`${base}/properties/${name}`);
  const leaf = (name: string, fields: Fields) =>
    node(`${base}/properties/${name}`, fields);
  const names = [
    "required",
    "nullable",
    "optional",
    "optionalNullable",
    "mixedEnum",
    "fixed",
    "anything",
    "nothing",
    "freeForm",
    "closedEmpty",
    "openWithSchema",
    "unionItems",
    "either",
    "exclusive",
    "derived",
    "tree",
  ];
  return probe(
    [
      node(base, {
        types: ["object"],
        required: ["required", "nullable", "undeclared"],
        properties: Object.fromEntries(
          names.map((name) => [name, field(name)]),
        ),
      }),
      leaf("required", { types: ["string"] }),
      leaf("nullable", { types: ["string", "null"] }),
      leaf("optional", { types: ["integer"] }),
      leaf("optionalNullable", { types: ["boolean", "null"] }),
      leaf("mixedEnum", {
        types: ["boolean", "integer", "null", "string"],
        enum: ["b", 2, true, null, "a", -1],
      }),
      leaf("fixed", { const: "fixed" }),
      leaf("anything", { booleanSchema: true }),
      leaf("nothing", { booleanSchema: false }),
      leaf("freeForm", { types: ["object"] }),
      leaf("closedEmpty", { types: ["object"], additionalProperties: false }),
      leaf("openWithSchema", {
        types: ["object"],
        required: ["count"],
        properties: {
          count: field("openWithSchema/count"),
          label: field("openWithSchema/label"),
        },
        additionalProperties: field("openWithSchema/extra"),
      }),
      leaf("openWithSchema/count", { types: ["integer"] }),
      leaf("openWithSchema/label", { types: ["string"] }),
      leaf("openWithSchema/extra", { types: ["boolean"] }),
      leaf("unionItems", {
        types: ["array"],
        items: field("unionItems/items"),
      }),
      leaf("unionItems/items", { types: ["string", "null"] }),
      leaf("either", { anyOf: [field("either/0"), field("either/1")] }),
      leaf("either/0", { types: ["string"] }),
      leaf("either/1", { types: ["integer"] }),
      leaf("exclusive", {
        types: ["object", "string"],
        oneOf: [field("exclusive/0"), field("exclusive/1")],
      }),
      leaf("exclusive/0", { types: ["string"] }),
      leaf("exclusive/1", {
        types: ["object"],
        required: ["kind"],
        properties: { kind: field("exclusive/1/kind") },
      }),
      leaf("exclusive/1/kind", { types: ["string"], enum: ["object"] }),
      leaf("derived", {
        allOf: [field("derived/base")],
        types: ["object"],
        required: ["id"],
      }),
      leaf("derived/base", { ref: sid(def("Base")) }),
      leaf("tree", { ref: sid(def("Tree")) }),
      node(def("Base"), {
        types: ["object"],
        properties: { id: sid(`${def("Base")}/properties/id`) },
      }),
      node(`${def("Base")}/properties/id`, { types: ["string"] }),
      node(def("Tree"), {
        types: ["array"],
        items: sid(`${def("Tree")}/items`),
      }),
      node(`${def("Tree")}/items`, { ref: sid(def("Tree")) }),
    ],
    { Probe: "Probe", Base: "Base", Tree: "Tree" },
  );
}
