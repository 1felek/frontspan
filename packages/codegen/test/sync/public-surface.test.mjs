import { expect, it } from "vitest";
import { compareSync } from "../../src/sync/diff.js";
import { observePublicSurface } from "../../src/sync/public-surface.js";
import { verifySnapshot } from "../../src/sync/snapshot.js";
import {
  bytes,
  changeText,
  fixture,
  hash,
  path,
  resource,
} from "./diff-fixture.mjs";

function compare(old, next) {
  const ready = ({ snapshot, ...evidence }) => {
    const verified = verifySnapshot(resource, bytes(snapshot));
    expect(verified.ok).toBe(true);
    return {
      ok: true,
      value: { snapshots: { [resource]: verified.value }, ...evidence },
      diagnostics: [],
    };
  };
  return compareSync(ready(old), ready(next));
}

it("reads emitted aliases and namespaces and does not treat nonbarrel exports as public", () => {
  const value = fixture();
  changeText(value, "catalog/index", (text) =>
    text.replace("TreeResult }", "TreeResult as Alias }"),
  );
  const found = [...observePublicSurface(value.artifacts).values()];
  expect(
    found
      .filter(({ path: file }) => file === path("catalog/index"))
      .map(({ name, originPath }) => [name, originPath]),
  ).toEqual([["Alias", path("catalog/types")]]);
  expect(
    found.find(
      ({ path: file, name }) =>
        file === path("index") && name === "catalog.Alias",
    ),
  ).toMatchObject({ originPath: path("catalog/types") });
  expect(
    found.some(({ name }) => name === "TreeNode" || name === "Branch"),
  ).toBe(false);
});

it("finds a byte-only public value export loss even if its type-only name remains", () => {
  const old = fixture();
  const next = fixture();
  for (const value of [old, next])
    changeText(
      value,
      "widgets/types",
      () => 'export const Widget = "small";\n',
    );
  changeText(old, "widgets/index", (text) =>
    text.replace("export type", "export"),
  );
  const result = compare(old, next);
  expect(result).toMatchObject({
    classification: "breaking",
    impactedEndpoints: ["widgets.read"],
    impactedArtifacts: [
      path("index"),
      path("widgets/index"),
      path("widgets/types"),
    ],
  });
  expect(
    result.changes.filter(({ kind }) => kind === "export-removed"),
  ).toHaveLength(2);
  expect(
    result.artifacts
      .filter(({ bytesChanged }) => bytesChanged)
      .map(({ path }) => path),
  ).toEqual([path("widgets/index")]);
});

it.each([
  ["missing binding", 'export type { Missing } from "./types.js";\n'],
  ["unsupported star re-export", 'export * from "./types.js";\n'],
  [
    "missing dependency evidence",
    'export type { TreeResult } from "../library/types.js";\n',
  ],
  ["external re-export", 'export { anything } from "zod/v4";\n'],
  [
    "duplicate binding",
    'export type { TreeResult, TreeResult } from "./types.js";\n',
  ],
  ["syntax failure", "export {\n"],
  ["directive escape", '/// <reference path="/some/other.ts" />\nexport {};\n'],
])("rejects incomplete or invalid finalized evidence: %s", (_label, text) => {
  const candidate = fixture();
  changeText(candidate, "catalog/index", () => text);
  expect(compare(fixture(), candidate)).toEqual({
    classification: "invalid",
    usablePlan: false,
  });
});

it("rejects a missing barrel inventory or mismatched finalized digest", () => {
  const noBarrels = fixture();
  noBarrels.artifacts = noBarrels.artifacts.filter(
    ({ kind }) => kind !== "barrel",
  );
  expect(compare(fixture(), noBarrels).classification).toBe("invalid");
  const badBytes = fixture();
  badBytes.artifacts[0].digest = hash("different bytes");
  expect(compare(fixture(), badBytes).classification).toBe("invalid");
});

it.each([
  ["ambient value", "export declare const TreeResult = 1;\n"],
  [
    "missing namespace member",
    'import type * as Shared from "../shared/types.js";\nexport type TreeResult = Shared.DoesNotExist;\n',
  ],
  [
    "unverified namespace access",
    'import * as Shared from "../shared/types.js";\nexport const TreeResult = Shared["DoesNotExist"];\n',
  ],
])("rejects %s in observed modules", (_reason, text) => {
  const value = fixture();
  changeText(value, "catalog/types", () => text);
  expect(compare(fixture(), value)).toEqual({
    classification: "invalid",
    usablePlan: false,
  });
});

it.each([
  ["* as Shared", "Shared.N.DoesNotExist"],
  ["* as Shared", 'Shared.N["DoesNotExist"]'],
  ["{ N }", "N.DoesNotExist"],
  ["{ N }", 'N["DoesNotExist"]'],
])(
  "rejects unverified generated namespace access via %s: %s",
  (binding, expression) => {
    const next = fixture();
    const shared = next.artifacts.find(
      (file) => file.path === path("shared/types"),
    );
    shared.dependencies.push(path("widgets/types"));
    changeText(
      next,
      "shared/types",
      (text) => `${text}export * as N from "../widgets/types.js";\n`,
    );
    changeText(next, "widgets/types", () => "export const Widget = 1;\n");
    changeText(
      next,
      "widgets/index",
      () => 'export { Widget } from "./types.js";\n',
    );
    changeText(
      next,
      "catalog/types",
      () =>
        `import ${binding} from "../shared/types.js";\nexport const TreeResult = ${expression};\n`,
    );
    expect(compare(fixture(), next)).toEqual({
      classification: "invalid",
      usablePlan: false,
    });
  },
);
