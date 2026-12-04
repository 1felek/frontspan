import type { SchemaNode } from "@frontspan/core";
import { describe, expect, it } from "vitest";

import { emitSchemaArtifacts } from "../../src/schemas/index.js";
import { recursiveCases, recursiveInput } from "../fixtures/recursive.js";

const path = "src/generated/shared/schemas.ts";
const catalog = "src/generated/catalog/schemas.ts";
const params = "src/generated/params/schemas.ts";
const dataBinding = {
  dataEndpointId: "catalog.read",
  path: catalog,
  exportName: "ReadTreeDataSchema",
};
const model = (name: string) =>
  JSON.stringify(["synthetic-trees", "trees.json", `/definitions/${name}`]);
const bindings = [
  { schemaId: model("TreeNode"), path, exportName: "TreeNodeSchema" },
  { schemaId: model("Branch"), path, exportName: "BranchSchema" },
];

describe("standalone Zod emission", () => {
  it("renders the selected recursive group and ignores source-only models", () => {
    const result = emitSchemaArtifacts(recursiveInput, bindings);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.map((artifact) => artifact.path)).toEqual([path]);
    const [{ content }] = result.value;
    expect(content).toContain('from "zod/v4"');
    expect(content).toContain("z.lazy(() => _TreeNodeSchema)");
    expect(content).toContain("z.lazy(() => _BranchSchema)");
    expect(content).toContain(JSON.stringify('display/name~"'));
    expect(content).not.toMatch(
      /AuditRecord|UpstreamEnvelope|notAnExpression/u,
    );
    expect(
      emitSchemaArtifacts(recursiveCases.reordered(), [...bindings].reverse()),
    ).toEqual(result);
  });

  it("rejects an unselected binding without returning partial drafts", () => {
    expect(
      emitSchemaArtifacts(recursiveInput, [
        ...bindings,
        {
          schemaId: model("AuditRecord"),
          path,
          exportName: "AuditRecordSchema",
        },
      ]),
    ).toEqual({
      ok: false,
      diagnostics: [
        expect.objectContaining({
          code: "GEN_ZOD_INVALID_BINDING",
          phase: "generate",
        }),
      ],
    });
  });

  it("reuses allocated models and checks the entire file's dependency union", () => {
    const [parameter] = recursiveInput.ir.endpoints["catalog.read"].parameters;
    const plan = [
      ...bindings.map((binding) => ({ ...binding, dependencies: [] })),
      {
        schemaId: parameter.schema,
        path: params,
        exportName: "IdSchema",
        dependencies: [],
      },
      {
        inputEndpointId: "catalog.read",
        path: catalog,
        exportName: "ReadTreeInputSchema",
        dependencies: [params, path],
      },
      { ...dataBinding, dependencies: [params, path] },
    ];
    const result = emitSchemaArtifacts(recursiveInput, plan);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const output = result.value.find(({ path }) => path === catalog)?.content;
    expect(output).toContain('from "../shared/schemas.js"');
    expect(output).toContain('from "../params/schemas.js"');
    expect(output).toContain("z.lazy(() => _import0)");
    expect(output).not.toContain('"children"');
    expect(
      emitSchemaArtifacts(recursiveCases.reordered(), [...plan].reverse()),
    ).toEqual(result);
    expect(
      emitSchemaArtifacts(
        recursiveInput,
        plan.map((binding) =>
          binding.path === catalog
            ? { ...binding, dependencies: [path, params] }
            : binding,
        ),
      ),
    ).toEqual({
      ok: false,
      diagnostics: [
        expect.objectContaining({ code: "GEN_ZOD_INVALID_BINDING" }),
      ],
    });
  });

  it("rejects binding more than one validator target to an export", () => {
    expect(
      emitSchemaArtifacts(recursiveInput, [
        { ...dataBinding, inputEndpointId: dataBinding.dataEndpointId },
      ]),
    ).toEqual({
      ok: false,
      diagnostics: [
        expect.objectContaining({ code: "GEN_ZOD_INVALID_BINDING" }),
      ],
    });
  });

  it.each([
    { expected: [] },
    { expected: [path, path] },
    { expected: [catalog, path] },
    { expected: [params] },
    { expected: [path, catalog] },
  ])("rejects a stale file dependency projection $expected", ({ expected }) => {
    expect(
      emitSchemaArtifacts(recursiveInput, [
        ...bindings,
        { ...dataBinding, dependencies: [path] },
        {
          inputEndpointId: "catalog.read",
          path: catalog,
          exportName: "ReadTreeInputSchema",
          dependencies: expected,
        },
      ]),
    ).toEqual({
      ok: false,
      diagnostics: [
        expect.objectContaining({ code: "GEN_ZOD_INVALID_BINDING" }),
      ],
    });
  });

  it.each(["202", "204", "2XX", "default", "400"])(
    "rejects a data binding for status %s",
    (status) => {
      const input = recursiveCases.reordered();
      input.ir.endpoints["catalog.read"].success[0].status = status;
      expect(emitSchemaArtifacts(input, [...bindings, dataBinding])).toEqual({
        ok: false,
        diagnostics: [
          expect.objectContaining({ code: "GEN_ZOD_UNSUPPORTED_SCHEMA" }),
        ],
      });
    },
  );

  it.each([
    "multiple successes",
    "bodyless data",
    "multiple media",
    "non-JSON media",
    "missing schema",
    "encoding",
    "non-identity mapping",
    "unsupported schema",
  ])("fails terminally on data with %s", (shape) => {
    const input = recursiveCases.reordered();
    const endpoint = input.ir.endpoints["catalog.read"];
    const [success] = endpoint.success;
    const [media] = success.media;
    switch (shape) {
      case "multiple successes":
        endpoint.success.push({ ...success, status: "201" });
        break;
      case "bodyless data":
        success.media = [];
        break;
      case "multiple media":
        success.media.push({
          ...media,
          contentType: "application/problem+json",
        });
        break;
      case "non-JSON media":
        media.contentType = "application/xml";
        break;
      case "missing schema":
        delete media.schema;
        break;
      case "encoding":
        media.encoding = {};
        break;
      case "non-identity mapping":
        endpoint.responseMapping = { data: "/payload" };
        break;
      case "unsupported schema":
        input.ir.schemas[media.schema!].constraints = { minProperties: 1 };
        break;
    }
    expect(emitSchemaArtifacts(input, [...bindings, dataBinding])).toEqual({
      ok: false,
      diagnostics: [
        expect.objectContaining({ code: "GEN_ZOD_UNSUPPORTED_SCHEMA" }),
      ],
    });
  });

  it("does not allocate a result validator for a bodyless response", () => {
    const input = recursiveCases.reordered();
    const endpoint = input.ir.endpoints["library.save"];
    endpoint.responseKind = "empty";
    endpoint.success = [{ status: "204", media: [], headers: {} }];
    const inputOnly = emitSchemaArtifacts(input, [
      ...bindings,
      { inputEndpointId: endpoint.id, path, exportName: "SaveTreeInputSchema" },
    ]);
    expect(inputOnly.ok).toBe(true);
    if (inputOnly.ok) {
      expect(inputOnly.value[0].content).toContain(
        "export const SaveTreeInputSchema",
      );
      expect(inputOnly.value[0].content).not.toContain("SaveTreeDataSchema");
    }
    expect(
      emitSchemaArtifacts(input, [
        ...bindings,
        {
          inputEndpointId: endpoint.id,
          path,
          exportName: "SaveTreeInputSchema",
        },
        { dataEndpointId: endpoint.id, path, exportName: "SaveTreeDataSchema" },
      ]),
    ).toEqual({
      ok: false,
      diagnostics: [
        expect.objectContaining({ code: "GEN_ZOD_UNSUPPORTED_SCHEMA" }),
      ],
    });
  });

  it.each<Partial<SchemaNode>>([
    { format: "int32" },
    { constraints: { minProperties: 1 } },
    { readOnly: true },
    { oneOf: [model("Branch")] },
    { required: ["missing"] },
    { properties: { ["__proto__"]: model("Branch") } },
    { properties: { toString: model("Branch") }, required: [] },
    { types: ["object", "array"] },
  ])("fails closed on unsupported or ambiguous schema %j", (fields) => {
    const input = recursiveCases.reordered();
    Object.assign(input.ir.schemas[model("TreeNode")], fields);
    expect(emitSchemaArtifacts(input, bindings)).toEqual({
      ok: false,
      diagnostics: [
        expect.objectContaining({
          code: "GEN_ZOD_UNSUPPORTED_SCHEMA",
          phase: "generate",
        }),
      ],
    });
  });

  it.each(["src/generated/café/schemas.ts", `${path}/nested/schemas.ts`])(
    "rejects a binding path outside the direct portable domain layout: %s",
    (invalidPath) => {
      expect(
        emitSchemaArtifacts(recursiveInput, [
          bindings[0],
          { ...bindings[1], path: invalidPath },
        ]),
      ).toEqual({
        ok: false,
        diagnostics: [
          expect.objectContaining({ code: "GEN_ZOD_INVALID_BINDING" }),
        ],
      });
    },
  );

  it("rejects exponential inline expansion without returning partial output", () => {
    const input = recursiveCases.reordered();
    const root = model("TreeNode");
    const origin = input.ir.schemas[root].origin;
    for (let index = 0; index <= 26; index++) {
      const id = index === 0 ? root : `inline-${index}`;
      const child = `inline-${index + 1}`;
      input.ir.schemas[id] =
        index === 26
          ? { id, origin, types: ["string"] }
          : {
              id,
              origin,
              types: ["object"],
              properties: { a: child, b: child },
              required: ["a", "b"],
              additionalProperties: false,
            };
    }
    expect(emitSchemaArtifacts(input, [bindings[0]])).toEqual({
      ok: false,
      diagnostics: [
        expect.objectContaining({ code: "GEN_ZOD_EXPANSION_LIMIT" }),
      ],
    });
  });

  it("does not duplicate inline type text for every level of an open object chain", () => {
    const input = recursiveCases.reordered();
    const root = model("TreeNode");
    const origin = input.ir.schemas[root].origin;
    for (let index = 0; index <= 30; index++) {
      const id = index === 0 ? root : `open-${index}`;
      input.ir.schemas[id] =
        index === 30
          ? { id, origin, types: ["string"] }
          : {
              id,
              origin,
              types: ["object"],
              properties: { child: `open-${index + 1}` },
              required: ["child"],
            };
    }
    const result = emitSchemaArtifacts(input, [bindings[0]]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value[0].content.length).toBeLessThan(10_000);
  });

  it("rejects compounded typed-catchall type text independently of render visits", () => {
    const input = recursiveCases.reordered();
    const root = model("TreeNode");
    const { origin } = input.ir.schemas[root];
    input.ir.schemas.extra = { id: "extra", origin, types: ["string"] };
    for (let level = 0; level <= 30; level++) {
      const id = level === 0 ? root : `catchall-${level}`;
      input.ir.schemas[id] =
        level === 30
          ? { id, origin, types: ["string"] }
          : {
              id,
              origin,
              types: ["object"],
              properties: { child: `catchall-${level + 1}` },
              required: ["child"],
              additionalProperties: "extra",
            };
    }
    expect(emitSchemaArtifacts(input, [bindings[0]])).toEqual({
      ok: false,
      diagnostics: [
        expect.objectContaining({ code: "GEN_ZOD_EXPANSION_LIMIT" }),
      ],
    });
  });

  it("rejects splitting a recursive validator group across modules", () => {
    expect(
      emitSchemaArtifacts(
        recursiveInput,
        bindings.map((binding) =>
          binding.exportName === "BranchSchema"
            ? { ...binding, path: "src/generated/library/schemas.ts" }
            : binding,
        ),
      ),
    ).toEqual({
      ok: false,
      diagnostics: [
        expect.objectContaining({ code: "GEN_ZOD_INVALID_BINDING" }),
      ],
    });
  });

  it("rejects a non-productive reference cycle even with allocated bindings", () => {
    const input = recursiveCases.reordered();
    const tree = input.ir.schemas[model("TreeNode")];
    const branch = input.ir.schemas[model("Branch")];
    input.ir.schemas[tree.id] = {
      id: tree.id,
      origin: tree.origin,
      ref: branch.id,
    };
    input.ir.schemas[branch.id] = {
      id: branch.id,
      origin: branch.origin,
      ref: tree.id,
    };
    expect(emitSchemaArtifacts(input, bindings)).toEqual({
      ok: false,
      diagnostics: [
        expect.objectContaining({ code: "GEN_ZOD_UNSUPPORTED_SCHEMA" }),
      ],
    });
  });
});
