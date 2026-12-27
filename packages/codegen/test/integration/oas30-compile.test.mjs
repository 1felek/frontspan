import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { pinnedCompiler } from "./run-consumer.mjs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { expect, test } from "vitest";
import { generateDocument } from "./oas30-fixture.mjs";

const workspace = new URL("../../../../", import.meta.url);
const fixture = fileURLToPath(
  new URL("fixtures/projects/existing-next/", workspace),
);

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const endpoints = [
  {
    id: "catalog.detail",
    name: "getItem",
    source: { method: "GET", path: "/catalog/items/{itemId}" },
  },
  {
    id: "orders.create",
    name: "createOrder",
    source: { method: "POST", path: "/orders" },
  },
  {
    id: "orders.preview",
    name: "previewOrder",
    source: { method: "POST", path: "/orders/preview" },
  },
];

function contract() {
  const document = readJson(
    new URL("fixtures/contracts/catalog-order/openapi-3.0.json", workspace),
  );
  document.paths["/catalog/items/{itemId}"].get.parameters = [
    { in: "query", name: "region", required: true, schema: { type: "string" } },
    { in: "query", name: "active", schema: { type: "boolean" } },
    {
      in: "query",
      name: "levels",
      explode: false,
      schema: { type: "array", items: { type: "integer" } },
    },
  ];
  const { requestBody, responses } = document.paths["/orders"].post;
  document.paths["/orders/preview"] = {
    post: {
      parameters: [
        {
          in: "query",
          name: "tags",
          schema: { type: "array", items: { type: "string" } },
        },
      ],
      requestBody: { ...requestBody, required: false },
      responses: { 200: responses[201] },
    },
  };
  const item = document.components.schemas.CatalogItem;
  item.required.push("price");
  Object.assign(item.properties, {
    price: { type: "number", nullable: true },
    discount: { type: "number", nullable: true },
    state: { type: "string", enum: ["new", "used"] },
    rank: { type: "integer", enum: [1, 2] },
    listed: { type: "boolean", enum: [true] },
  });
  return document;
}

const imports = `import type * as api from "./src/generated/index.js";
import type { GetItemData, GetItemInput } from "./src/generated/catalog/index.js";
import type { CreateOrderData, CreateOrderInput, PreviewOrderInput } from "./src/generated/orders/index.js";
import type { CatalogItem, Category, Problem } from "./src/generated/shared/index.js";
`;
const positive = `${imports}
const path = { itemId: "box" };
const query = { region: "north" };
const minimal: GetItemInput = { path, query };
const full: api.catalog.GetItemInput = { path, query: { ...query, active: true, levels: [1, 2] } };
const item: CatalogItem = { id: "box", name: "Box", price: null };
const category: Category = { id: "root", children: [{ id: "leaf", featured: item }] };
const detail: GetItemData = { ...item, category, price: 5, discount: null, state: "new", rank: 1, listed: true };
const shared: api.shared.CatalogItem = { ...detail, discount: 1, state: "used", rank: 2 };
const create: CreateOrderInput = { body: { item: shared, quantity: 2 } };
const empty: PreviewOrderInput = {};
const preview: api.orders.PreviewOrderInput = { body: create.body, query: { tags: ["bulk"] } };
const created: CreateOrderData = { id: "order", item: detail };
const child: Category | undefined = created.item.category?.children?.[0];
const problem: Problem = { message: "Unavailable" };
`;

// One independent error per line. Check the offending token as well as the
// reason so an unrelated type error cannot satisfy a negative control.
const controls = [
  [
    "const noPath: GetItemInput = { query };",
    "noPath",
    2741,
    "Property 'path' is missing",
  ],
  [
    "const noId: GetItemInput = { path: {}, query };",
    "path",
    2741,
    "Property 'itemId' is missing",
  ],
  [
    "const noQuery: GetItemInput = { path };",
    "noQuery",
    2741,
    "Property 'query' is missing",
  ],
  [
    "const noRegion: GetItemInput = { path, query: {} };",
    "query",
    2741,
    "Property 'region' is missing",
  ],
  [
    "const badActive: GetItemInput = { path, query: { ...query, active: 1 } };",
    "active",
    2322,
    "not assignable to type 'boolean",
  ],
  [
    'const badLevel: GetItemInput = { path, query: { ...query, levels: ["one"] } };',
    '"one"',
    2322,
    "not assignable to type 'number'",
  ],
  [
    "const badTag: PreviewOrderInput = { query: { tags: [1] } };",
    "1",
    2322,
    "not assignable to type 'string'",
  ],
  [
    "const noBody: CreateOrderInput = {};",
    "noBody",
    2741,
    "Property 'body' is missing",
  ],
  [
    "const noQuantity: PreviewOrderInput = { body: { item } };",
    "body",
    2741,
    "Property 'quantity' is missing",
  ],
  [
    'const noPrice: CatalogItem = { id: "x", name: "Box" };',
    "noPrice",
    2741,
    "Property 'price' is missing",
  ],
  [
    'const noName: CatalogItem = { id: "x", price: null };',
    "noName",
    2741,
    "Property 'name' is missing",
  ],
  [
    'const badPrice: CatalogItem = { ...item, price: "free" };',
    "price",
    2322,
    "Type 'string' is not assignable to type 'number",
  ],
  [
    "const badDiscount: CatalogItem = { ...item, discount: false };",
    "discount",
    2322,
    "Type 'boolean' is not assignable to type 'number",
  ],
  [
    "const nullName: CatalogItem = { ...item, name: null };",
    "name",
    2322,
    "Type 'null' is not assignable to type 'string'",
  ],
  [
    "const nullState: CatalogItem = { ...item, state: null };",
    "state",
    2322,
    "Type 'null' is not assignable",
  ],
  [
    'const badState: CatalogItem = { ...item, state: "lost" };',
    "state",
    2322,
    `Type '"lost"' is not assignable`,
  ],
  [
    "const badRank: CatalogItem = { ...item, rank: 3 };",
    "rank",
    2322,
    "Type '3' is not assignable",
  ],
  [
    "const badListed: CatalogItem = { ...item, listed: false };",
    "listed",
    2322,
    "Type 'false' is not assignable",
  ],
  [
    'const badChild: Category = { id: "x", children: [{}] };',
    "{}",
    2741,
    "Property 'id' is missing",
  ],
  [
    'import type { AuditRecord } from "./src/generated/shared/index.js";',
    "AuditRecord",
    2305,
    "has no exported member 'AuditRecord'",
  ],
];

function inventory(root) {
  const files = new Map();
  for (const entry of readdirSync(root, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (entry.isDirectory()) continue;
    expect(entry.isFile(), entry.name).toBe(true);
    const path = join(entry.parentPath, entry.name);
    files.set(relative(root, path), readFileSync(path));
  }
  return files;
}

function compile(cwd, expected) {
  const result = spawnSync(
    "/usr/bin/sandbox-exec",
    [
      "-p",
      "(version 1) (allow default) (deny network*) (deny file-write*)",
      process.execPath,
      pinnedCompiler(),
      "--project",
      "tsconfig.json",
      "--noEmit",
      "--incremental",
      "false",
      "--pretty",
      "false",
    ],
    {
      cwd,
      encoding: "utf8",
      env: { NODE_DISABLE_COMPILE_CACHE: "1" },
      timeout: 30_000,
    },
  );
  if (result.error) throw result.error;
  expect(result.stderr).toBe("");
  expect(result.status, result.stdout).toBe(expected.length ? 2 : 0);
  const lines = result.stdout.trimEnd().split("\n").filter(Boolean);
  expect(lines).toHaveLength(expected.length);
  for (const [index, { prefix, reason }] of expected.entries()) {
    expect(lines[index].startsWith(prefix), lines[index]).toBe(true);
    expect(lines[index]).toContain(reason);
  }
}

test.runIf(process.platform === "darwin")(
  "typechecks real OAS 3.0 barrels in a disposable existing-next application offline",
  async () => {
    expect(
      readJson(new URL("package.json", workspace)).devDependencies.typescript,
    ).toBe("6.0.3");
    const original = inventory(fixture);
    const temp = mkdtempSync(join(tmpdir(), "frontspan-oas30-"));
    try {
      const modules = join(temp, "declarations");
      const cache = spawnSync(
        "python3",
        [
          "-I",
          fileURLToPath(new URL("./next-declarations.py", import.meta.url)),
          join(fixture, "package-lock.json"),
          modules,
        ],
        { encoding: "utf8", timeout: 30000 },
      );
      if (cache.error) throw cache.error;
      expect(cache.status, cache.stderr).toBe(0);
      expect(readJson(join(modules, "next/package.json")).version).toBe(
        "16.5.1",
      );
      const cwd = join(temp, "existing-next");
      cpSync(fixture, cwd, { recursive: true });
      expect(inventory(cwd)).toEqual(original);
      expect(
        readJson(join(cwd, "tsconfig.json")).compilerOptions,
      ).toMatchObject({ strict: true, moduleResolution: "bundler" });
      const result = await generateDocument(contract(), "json", endpoints);
      expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
      const yaml = await generateDocument(contract(), "yaml", endpoints);
      expect(yaml.ok, JSON.stringify(yaml.diagnostics)).toBe(true);
      expect(yaml.value.artifacts).toStrictEqual(result.value.artifacts);
      expect(yaml.value.resolved.documents.root.rawDigest).not.toBe(
        result.value.resolved.documents.root.rawDigest,
      );
      for (const { path, content } of result.value.artifacts) {
        expect(path).toMatch(
          /^src\/generated\/(?:index|(?:catalog|orders|shared)\/(?:types|index))\.ts$/,
        );
        mkdirSync(dirname(join(cwd, path)), { recursive: true });
        writeFileSync(join(cwd, path), content, { flag: "wx" });
      }
      symlinkSync(modules, join(cwd, "node_modules"), "dir");
      const consumer = join(cwd, "consumer.ts");
      writeFileSync(consumer, positive, { flag: "wx" });
      compile(cwd, []);
      const first = positive.split("\n").length;
      const expected = controls.map(([source, token, code, reason], index) => {
        const column = source.indexOf(token) + 1;
        expect(column).toBeGreaterThan(0);
        const prefix = `consumer.ts(${first + index},${column}): error TS${code}: `;
        return { prefix, reason };
      });
      writeFileSync(
        consumer,
        positive + controls.map(([source]) => source).join("\n"),
      );
      compile(cwd, expected);
    } finally {
      rmSync(temp, { recursive: true, force: true });
      expect(inventory(fixture)).toEqual(original);
    }
  },
  90_000,
);
