// Compiles emitted drafts with the workspace-pinned TypeScript compiler in a
// fresh temporary consumer, and executes the emitted ESM barrels in Node.
// Only this harness touches the filesystem; the emitter itself never does.
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { describe, expect, test } from "vitest";
import { planGeneration } from "../../src/plan/index.js";
import { emitTypeArtifacts } from "../../src/types/index.js";
import {
  def,
  hostileProbe,
  node,
  probe,
  semanticProbe,
  syntheticInput,
  syntheticPlan,
} from "./synthetic.js";

const pinned = JSON.parse(
  readFileSync(
    join(
      dirname(createRequire(import.meta.url).resolve("typescript")),
      "..",
      "package.json",
    ),
    "utf8",
  ),
).version;

const strict = {
  strict: true,
  target: "es2024",
  lib: ["es2024"],
  types: [],
  skipLibCheck: false,
  isolatedModules: true,
  verbatimModuleSyntax: true,
  noUnusedLocals: true,
  noUnusedParameters: true,
  noUncheckedIndexedAccess: true,
  noPropertyAccessFromIndexSignature: true,
  noImplicitOverride: true,
  forceConsistentCasingInFileNames: true,
};

const configs = {
  "NodeNext, exactOptionalPropertyTypes": {
    ...strict,
    module: "nodenext",
    moduleResolution: "nodenext",
    exactOptionalPropertyTypes: true,
  },
  "Bundler, default optional properties": {
    ...strict,
    module: "esnext",
    moduleResolution: "bundler",
  },
};

function emitted({ input, plan }) {
  const outcome = emitTypeArtifacts(input, plan);
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.diagnostics));
  return Object.fromEntries(
    outcome.value.map(({ path, content }) => [path, content]),
  );
}

/** Stage files into a fresh ESM consumer, compile, and optionally run a module. */
async function compile(files, options, { emit = false, run } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "frontspan-types-")));
  try {
    files = {
      "package.json": '{ "private": true, "type": "module" }\n',
      ...files,
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    const { options: parsed, errors } = ts.convertCompilerOptionsFromJson(
      {
        ...options,
        noEmit: !emit,
        outDir: emit ? "out" : undefined,
        rootDir: ".",
      },
      dir,
    );
    expect(errors).toEqual([]);
    const program = ts.createProgram({
      rootNames: Object.keys(files)
        .filter((path) => path.endsWith(".ts"))
        .map((path) => join(dir, path)),
      options: parsed,
    });
    const diagnostics = [
      ...ts.getPreEmitDiagnostics(program),
      ...(emit ? program.emit().diagnostics : []),
    ].map((diagnostic) => {
      const message = ts.flattenDiagnosticMessageText(
        diagnostic.messageText,
        "\n",
      );
      if (!diagnostic.file) return message;
      const { line } = diagnostic.file.getLineAndCharacterOfPosition(
        diagnostic.start ?? 0,
      );
      return `${diagnostic.file.fileName.slice(dir.length + 1)}:${line + 1} ${message}`;
    });
    const result =
      run && diagnostics.length === 0
        ? await import(pathToFileURL(join(dir, "out", run)).href)
        : undefined;
    return { diagnostics, result };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const consumer = `import type * as api from "./src/generated/index.js";
import type { GetItemData, GetItemInput } from "./src/generated/catalog/index.js";
import type {
  CancelOrderData,
  CancelOrderInput,
  CreateOrderData,
  CreateOrderInput,
  Order,
  OrderRequest,
} from "./src/generated/orders/index.js";
import type { CatalogItem, Category } from "./src/generated/shared/index.js";

export const minimal: CatalogItem = { id: "i1", name: "Minimal", price: null };
export const category: Category = {
  id: "c1",
  children: [{ id: "c2", children: [] }],
  featured: minimal,
};
export const item: api.shared.CatalogItem = {
  id: "i2",
  name: "Full",
  price: 10,
  discount: null,
  category,
  status: "active",
  tags: ["a"],
};
export const deep: Category["children"] = [
  { id: "c3", featured: { ...minimal, category: { id: "c4" } } },
];
// @ts-expect-error price is required even though it is nullable
export const missingPrice: CatalogItem = { id: "i3", name: "Missing" };
// @ts-expect-error name is not nullable
export const nullName: CatalogItem = { id: "i4", name: null, price: 1 };
// @ts-expect-error status is a closed enumeration
export const badStatus: CatalogItem = { ...minimal, status: "unknown" };
// @ts-expect-error price is a number or null
export const stringPrice: CatalogItem = { ...minimal, price: "1" };
// @ts-expect-error a category child must itself be a category
export const badChild: Category = { id: "c5", children: [{ name: "c6" }] };

export const getInput: GetItemInput = { path: { itemId: "i1" } };
export const fullInput: api.catalog.GetItemInput = {
  path: { itemId: "i1" },
  query: { expand: ["category", "featured"] },
  headers: { "X-Request-Id": "r1" },
};
// @ts-expect-error the path group is required
export const noPath: GetItemInput = {};
// @ts-expect-error itemId is required
export const noItemId: GetItemInput = { path: {} };
// @ts-expect-error expand values are closed
export const badExpand: GetItemInput = { path: { itemId: "i1" }, query: { expand: ["price"] } };
// @ts-expect-error input is grouped by location, not flat
export const flat: GetItemInput = { itemId: "i1" };
export const data: GetItemData = item;

export const request: OrderRequest = { item: minimal, quantity: 1 };
export const create: CreateOrderInput = { body: { ...request, note: null } };
// @ts-expect-error the body is required
export const noBody: CreateOrderInput = {};
// @ts-expect-error quantity is required
export const noQuantity: CreateOrderInput = { body: { item: minimal } };
export const created: CreateOrderData = {
  id: "o1",
  item: minimal,
  note: null,
  metadata: { channel: "web" },
};
export const order: Order = created;
// @ts-expect-error note is required and nullable, not optional
export const noNote: Order = { id: "o2", item: minimal };
// @ts-expect-error metadata values are strings
export const badMetadata: Order = { ...created, metadata: { count: 1 } };

export const cancel: CancelOrderInput = { path: { orderId: "o1" } };
export const cancelled: CancelOrderData = undefined;
// @ts-expect-error a bodyless endpoint exposes no data
export const cancelledBody: CancelOrderData = { id: "o1" };
// @ts-expect-error the unselected audit model is not generated
export type Audit = api.orders.AuditRecord;
// @ts-expect-error error schemas are not part of the exposed data surface
export type ProblemType = api.shared.Problem;
// @ts-expect-error domains do not leak each other's names
export type Leak = api.catalog.Order;
`;

const exactOnly = `import type { CatalogItem } from "./src/generated/shared/index.js";
// @ts-expect-error an absent optional property is not an explicit undefined
export const explicitUndefined: CatalogItem = { id: "i", name: "n", price: null, discount: undefined };
`;

const runtime = `import * as api from "./src/generated/index.js";
import * as shared from "./src/generated/shared/index.js";
export const namespaces = Object.keys(api).sort();
export const sharedValues = Object.keys(shared);
`;

const semanticConsumer = `import type { Base, Probe, Tree } from "./src/generated/probe/types.js";

export const minimal: Probe = { required: "r", nullable: null, undeclared: 0 };
export const full: Probe = {
  ...minimal,
  optional: 1,
  optionalNullable: null,
  mixedEnum: -1,
  fixed: "fixed",
  anything: { any: ["thing"] },
  freeForm: { a: 1 },
  closedEmpty: {},
  openWithSchema: { count: 1, label: "l", flag: true },
  unionItems: ["a", null],
  either: 2,
  exclusive: "text",
  derived: { id: "d" },
  tree: [[], [[]]],
};
export const base: Base = {};
export const tree: Tree = [];
// @ts-expect-error a required nullable property cannot be omitted
export const noNullable: Probe = { required: "r", undeclared: 0 };
// @ts-expect-error a required undeclared property stays required
export const noUndeclared: Probe = { required: "r", nullable: null };
// @ts-expect-error false schemas admit no value
export const something: Probe = { ...minimal, nothing: 1 };
// @ts-expect-error enum members are closed
export const badEnum: Probe = { ...minimal, mixedEnum: false };
// Documented static widening: extra keys also admit declared property types.
export const widened: Probe = { ...minimal, openWithSchema: { count: 1, flag: "yes" } };
// @ts-expect-error additional values outside every declared type are rejected
export const badExtra: Probe = { ...minimal, openWithSchema: { count: 1, flag: [] } };
// @ts-expect-error a closed empty object admits no properties
export const notEmpty: Probe = { ...minimal, closedEmpty: { a: 1 } };
// @ts-expect-error allOf keeps the derived requirement
export const noDerivedId: Probe = { ...minimal, derived: {} };
`;

describe(`emitted TypeScript compiles with pinned TypeScript ${pinned}`, () => {
  test("the workspace pin is the compiler under test", () => {
    expect(pinned).toBe("6.0.3");
    expect(ts.version).toBe(pinned);
  });

  for (const [name, options] of Object.entries(configs)) {
    test(`two-domain synthetic consumer: ${name}`, async () => {
      const files = {
        ...emitted({ input: syntheticInput(), plan: syntheticPlan() }),
        "consumer.ts": consumer,
        ...(options.exactOptionalPropertyTypes && { "exact.ts": exactOnly }),
      };
      expect((await compile(files, options)).diagnostics).toEqual([]);
    });

    test(`every supported schema form: ${name}`, async () => {
      const files = {
        ...emitted(semanticProbe()),
        "consumer.ts": semanticConsumer,
      };
      expect((await compile(files, options)).diagnostics).toEqual([]);
    });

    test(`hostile names, values and docs stay inert: ${name}`, async () => {
      const files = emitted(hostileProbe());
      expect((await compile(files, options)).diagnostics).toEqual([]);
    });
  }

  test("documentation cannot introduce TypeScript compiler directives", async () => {
    const options = configs["NodeNext, exactOptionalPropertyTypes"];
    for (const description of [
      "@ts-expect-error",
      "@ts-ignore",
      "@ts-nocheck",
    ]) {
      const path = "src/generated/probe/types.ts";
      const files = emitted(
        probe([node(def("Probe"), { types: ["string"], description })]),
      );
      expect((await compile(files, options)).diagnostics).toEqual([]);
      const invalid = files[path].replace(
        "export type Probe = string;",
        "export type Probe = UnknownProbeType;",
      );
      expect(
        (await compile({ ...files, [path]: invalid }, options)).diagnostics,
      ).toEqual([
        expect.stringContaining("Cannot find name 'UnknownProbeType'"),
      ]);
    }
  });

  test("actual planner output compiles with a portable non-default root", async () => {
    const input = { ...syntheticInput(), generatedRoot: "src/générated types" };
    const outcome = planGeneration(input);
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.diagnostics));
    const files = emitted({ input, plan: outcome.value });
    expect(Object.keys(files)).toContain(`${input.generatedRoot}/index.ts`);
    expect(
      (await compile(files, configs["NodeNext, exactOptionalPropertyTypes"]))
        .diagnostics,
    ).toEqual([]);
  });

  test("emitted ESM barrels resolve and execute in Node", async () => {
    const files = {
      ...emitted({ input: syntheticInput(), plan: syntheticPlan() }),
      "runtime.ts": runtime,
    };
    const { diagnostics, result } = await compile(
      files,
      configs["NodeNext, exactOptionalPropertyTypes"],
      {
        emit: true,
        run: "runtime.js",
      },
    );
    expect(diagnostics).toEqual([]);
    expect(result.namespaces).toEqual(["catalog", "orders", "shared"]);
    // Type-only barrels carry no runtime values.
    expect(result.sharedValues).toEqual([]);
  });

  test("a compile failure is reported, not hidden", async () => {
    const files = {
      ...emitted({ input: syntheticInput(), plan: syntheticPlan() }),
      "consumer.ts": `import type { CatalogItem } from "./src/generated/shared/index.js";\nexport const wrong: CatalogItem = { id: 1 };\n`,
    };
    const { diagnostics } = await compile(
      files,
      configs["Bundler, default optional properties"],
    );
    expect(diagnostics.length).toBeGreaterThan(0);
  });
});
