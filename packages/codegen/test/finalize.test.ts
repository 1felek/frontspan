import { describe, expect, it } from "vitest";
import {
  finalizeArtifacts,
  outputNormalizationVersion,
} from "../src/artifacts/index.js";
import type { ResolvedPlan } from "../src/internal/contracts.js";

const types = "src/generated/items/types.ts";
const barrel = "src/generated/items/index.ts";
const plan: ResolvedPlan = {
  planVersion: 1,
  inputDigest: "synthetic",
  artifacts: [
    {
      path: barrel,
      kind: "barrel",
      owners: [["domain", "items"]],
      dependencies: [types],
    },
    {
      path: types,
      kind: "types",
      owners: [["schema", "item"]],
      dependencies: [],
    },
  ],
  symbols: [],
};

const drafts = [
  { path: types, content: "\ufeffé\r\n" },
  { path: barrel, content: "a\rb" },
];

describe("finalizeArtifacts", () => {
  it("pins the exact normalized bytes to the recorded normalization version", () => {
    const normalize = (content: string) => {
      const result = finalizeArtifacts(
        { ...plan, artifacts: [plan.artifacts[1]] },
        [{ path: types, content }],
      );
      if (!result.ok) throw new Error("Expected valid synthetic drafts");
      return result.value[0].content;
    };
    // If an expected output changes, choose a new version; do not reuse this one.
    expect({
      version: outputNormalizationVersion,
      outputs: [
        "",
        "a",
        "a\n",
        "a\n\n",
        "\ufeff\ufeffa\ufeffb",
        "a\r\nb\rc\n\r",
        "a  \n\tb;;\n",
        "const x = {a:1,b:'2'}",
        "e\u0301\u2028\u00a0",
      ].map(normalize),
    }).toEqual({
      version: "0.0.0",
      outputs: [
        "\n",
        "a\n",
        "a\n",
        "a\n\n",
        "a\ufeffb\n",
        "a\nb\nc\n\n",
        "a  \n\tb;;\n",
        "const x = {a:1,b:'2'}\n",
        "e\u0301\u2028\u00a0\n",
      ],
    });
  });

  it("matches one draft per artifact, normalizes bytes and hashes in sorted order", () => {
    const result = finalizeArtifacts(plan, drafts);
    expect(result).toEqual(finalizeArtifacts(plan, [...drafts].reverse()));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.map(({ path, content }) => [path, content])).toEqual([
      [barrel, "a\nb\n"],
      [types, "é\n"],
    ]);
    expect(result.value[1].digest).toBe(
      "sha256:edd3a863872a04239eb29ad4bc12fc892b3d4ae57cc7e786a3697816f8e141c2",
    );
    expect(result.value[0].owners).toEqual(plan.artifacts[0].owners);
    expect(result.value[0].owners).not.toBe(plan.artifacts[0].owners);
    expect(result.value[0].owners[0]).not.toBe(plan.artifacts[0].owners[0]);
  });

  it("allows an empty plan and gives empty drafts a terminal newline", () => {
    expect(finalizeArtifacts({ ...plan, artifacts: [] }, [])).toEqual({
      ok: true,
      value: [],
      diagnostics: [],
    });
    expect(
      finalizeArtifacts(plan, [drafts[0], { path: barrel, content: "" }]),
    ).toMatchObject({
      ok: true,
      value: [{ content: "\n" }, { content: "é\n" }],
    });
  });

  it("rejects incomplete, extra, duplicate and non-UTF-8 drafts atomically", () => {
    const result = finalizeArtifacts(plan, [
      drafts[0],
      drafts[0],
      { path: "../unplanned/credential", content: "\ud800" },
    ]);
    expect(result).not.toHaveProperty("value");
    expect(result.diagnostics.map(({ code }) => code)).toEqual([
      "GEN_DRAFT_DUPLICATE",
      "GEN_DRAFT_ENCODING",
      "GEN_DRAFT_EXTRA",
      "GEN_DRAFT_MISSING",
    ]);
    expect(JSON.stringify(result)).not.toContain("credential");
  });

  it("rejects folded file/directory prefix conflicts even when every draft matches", () => {
    const nested = `${types.toUpperCase()}/nested.ts`;
    const result = finalizeArtifacts(
      {
        ...plan,
        artifacts: [...plan.artifacts, { ...plan.artifacts[1], path: nested }],
      },
      [...drafts, { path: nested, content: "export {};" }],
    );
    expect(result.ok).toBe(false);
    expect(result).not.toHaveProperty("value");
    expect(result.diagnostics.map(({ code }) => code)).toEqual([
      "GEN_PATH_PREFIX_COLLISION",
    ]);
  });

  it.each(["frontspan.config.json", "Frontspan/contracts/types.ts"])(
    "rejects a protected artifact even with a matching draft (%s)",
    (path) => {
      const result = finalizeArtifacts(
        { ...plan, artifacts: [{ ...plan.artifacts[1], path }] },
        [{ path, content: "export {};" }],
      );
      expect(result.ok).toBe(false);
      expect(result).not.toHaveProperty("value");
      expect(result.diagnostics.map(({ code }) => code)).toEqual([
        "GEN_INVALID_PATH",
      ]);
    },
  );

  it("rejects duplicate or folded artifact producers and absent dependency targets", () => {
    const badPlan = {
      ...plan,
      artifacts: [
        plan.artifacts[0],
        plan.artifacts[0],
        { ...plan.artifacts[0], path: barrel.toUpperCase() },
      ],
    };
    const result = finalizeArtifacts(badPlan, []);
    expect(result).not.toHaveProperty("value");
    expect(result.diagnostics.map(({ code }) => code)).toEqual([
      "GEN_ARTIFACT_DEPENDENCY",
      "GEN_DRAFT_MISSING",
      "GEN_DUPLICATE_PRODUCER",
      "GEN_PATH_COLLISION",
    ]);
  });
});
