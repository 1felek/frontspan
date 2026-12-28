import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { expect, test } from "vitest";
import { verify } from "../../../../scripts/oas30-replay-codec.mjs";
import { pinnedCompiler } from "./run-consumer.mjs";
import { side } from "./s807-fixture.mjs";

const pathOnly = '{ path: { itemId: "i" } }';
const positive = [
  'import type { CatalogItemInput as OldInput, CatalogItemData as OldData } from "./base/src/generated/catalog/index.js";',
  'import type { OrdersItemData as OldOrders } from "./base/src/generated/orders/index.js";',
  'import type * as old from "./base/src/generated/index.js";',
  'import type * as optional from "./optional/src/generated/index.js";',
  'import type * as required from "./required/src/generated/index.js";',
  'import type * as wide from "./wide/src/generated/index.js";',
  'import type { CatalogItemInput as OptionalInput } from "./optional/src/generated/catalog/index.js";',
  'import type { CatalogItemInput as RequiredInput } from "./required/src/generated/catalog/index.js";',
  'import type { OrdersItemData as WideOrders } from "./wide/src/generated/orders/index.js";',
  `const caller: OldInput = ${pathOnly};`,
  `const original: old.catalog.CatalogItemInput = ${pathOnly};`,
  `const direct: optional.catalog.CatalogItemInput = ${pathOnly};`,
  "const assigned: optional.catalog.CatalogItemInput = caller;",
  "const domain: OptionalInput = original;",
  "const empty: OptionalInput = { ...caller, query: {} };",
  'const full: OptionalInput = { ...caller, query: { locale: "en" } };',
  'const mandatory: RequiredInput = { ...caller, query: { locale: "en" } };',
  "declare const optionalData: optional.catalog.CatalogItemData;",
  "declare const requiredData: required.catalog.CatalogItemData;",
  "declare const ordersData: optional.orders.OrdersItemData;",
  "const a: OldData = optionalData;",
  "const b: OldData = requiredData;",
  "const c: OldOrders = ordersData;",
  "declare const oldData: OldData;",
  "const reverse: wide.catalog.CatalogItemData = oldData;",
  'const archived: wide.shared.Item = { id: "i", state: "archived" };',
  "const catalog: wide.catalog.CatalogItemData = archived;",
  "const orders: WideOrders = archived;",
];
const controls = [
  [
    `const missing: required.catalog.CatalogItemInput = ${pathOnly};`,
    "missing",
    2741,
    "Property 'query' is missing",
  ],
  [
    "const incompatible: required.catalog.CatalogItemInput = caller;",
    "incompatible",
    2741,
    "Property 'query' is missing",
  ],
  [
    "const noLocale: RequiredInput = { ...caller, query: {} };",
    "query",
    2741,
    "Property 'locale' is missing",
  ],
  [
    "const badLocale: OptionalInput = { ...caller, query: { locale: 1 } };",
    "locale",
    2322,
    "not assignable to type 'string",
  ],
  [
    "const badCatalog: OldData = catalog;",
    "badCatalog",
    2322,
    "Type '\"archived\"' is not assignable",
  ],
  [
    "const badOrders: OldOrders = orders;",
    "badOrders",
    2322,
    "Type '\"archived\"' is not assignable",
  ],
];

function compile(cwd, negatives) {
  const file = negatives.length ? "negative.ts" : "positive.ts";
  writeFileSync(
    join(cwd, file),
    [...positive, ...negatives.map(([line]) => line)].join("\n"),
    { flag: "wx" },
  );
  const run = spawnSync(
    "/usr/bin/sandbox-exec",
    [
      "-p",
      "(version 1) (allow default) (deny network*) (deny file-write*)",
      process.execPath,
      pinnedCompiler(),
      "--ignoreConfig",
      "--noEmit",
      "--strict",
      "--exactOptionalPropertyTypes",
      "--skipLibCheck",
      "--module",
      "preserve",
      "--moduleResolution",
      "bundler",
      "--pretty",
      "false",
      file,
    ],
    {
      cwd,
      encoding: "utf8",
      env: { NODE_DISABLE_COMPILE_CACHE: "1" },
      timeout: 30000,
    },
  );
  if (run.error) throw run.error;
  expect(run.stderr).toBe("");
  expect(run.status, run.stdout).toBe(negatives.length ? 2 : 0);
  // Keep indented TypeScript explanations with their primary diagnostic.
  const diagnostics = run.stdout
    .trimEnd()
    .split(/\n(?=\S)/u)
    .filter(Boolean);
  expect(diagnostics).toHaveLength(negatives.length);
  for (const [i, [line, token, code, reason]] of negatives.entries()) {
    const prefix = `${file}(${positive.length + i + 1},${line.indexOf(token) + 1}): error TS${code}: `;
    expect(diagnostics[i].startsWith(prefix), diagnostics[i]).toBe(true);
    expect(diagnostics[i]).toContain(reason);
  }
}

test.runIf(process.platform === "darwin")(
  "S8-07: actual replayed barrels accept old requests and expose incompatible responses",
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "frontspan-s807-"));
    try {
      for (const kind of ["base", "optional", "required", "wide"]) {
        const role = kind === "base" ? "baseline" : "candidate";
        const { bytes, pins } = await side(role, kind);
        const { artifacts } = await verify(role, bytes, pins);
        expect(artifacts).toHaveLength(7);
        for (const { path, content } of artifacts) {
          expect(path).toMatch(
            /^src\/generated\/(?:index|(?:catalog|orders|shared)\/(?:types|index))\.ts$/u,
          );
          const file = join(cwd, kind, path);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, content, { flag: "wx" });
        }
      }
      compile(cwd, []);
      compile(cwd, controls);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  90000,
);
