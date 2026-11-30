import { describe, expect, it } from "vitest";
import { inspectProject } from "../../src/scaffold/inspect.js";
import { previewManifestAdditions } from "../../src/scaffold/manifest-plan.js";
import { planScaffold } from "../../src/scaffold/plan.js";
import { approvals, existing, put } from "./fixtures.js";

const request = { operation: "init", modules: [] } as const;

async function planFixture(original: string) {
  const root = await existing();
  await put(root, "package.json", original);
  return planScaffold(await inspectProject(root), request, approvals);
}

describe("manifest addition preview", () => {
  it("preserves all original bytes apart from inserted direct package pins", async () => {
    const original = String.raw`{"name":"synthetic","number":90071992547409929999,"scripts":{"postinstall":"echo {fixture}"},"depen\u0064encies":{"next":"16.2.3","react":"19.2.3"},"devDependencies":{}}`;
    const plan = await planFixture(original);
    const result = previewManifestAdditions(original, plan);
    if (!result.ok) throw new Error("Expected a valid manifest preview");
    expect(result.changed).toBe(true);
    expect(
      result.text
        .replace('\n    "@frontspan/core": "0.4.2",', "")
        .replace('\n    "@frontspan/cli": "0.4.2"\n  ', ""),
    ).toBe(original);
    expect(JSON.parse(result.text)).toMatchObject({
      dependencies: {
        next: "16.2.3",
        react: "19.2.3",
        "@frontspan/core": "0.4.2",
      },
      devDependencies: { "@frontspan/cli": "0.4.2" },
      scripts: { postinstall: "echo {fixture}" },
    });
    expect(
      previewManifestAdditions(original, {
        ...plan,
        dependencies: plan.dependencies.toReversed(),
      }),
    ).toEqual(result);
  });

  it("inserts only a missing dependency map and keeps existing exact pins", async () => {
    const original =
      '{"dependencies":{"next":"16.2.3","@frontspan/core":"0.4.2"},"scripts":{"dev":"next dev"}}';
    const plan = await planFixture(original);
    const result = previewManifestAdditions(original, plan);
    if (!result.ok) throw new Error("Expected a valid manifest preview");
    expect(
      result.text.replace(
        '\n  "devDependencies": {\n    "@frontspan/cli": "0.4.2"\n  },',
        "",
      ),
    ).toBe(original);
    expect(JSON.parse(result.text).devDependencies).toEqual({
      "@frontspan/cli": "0.4.2",
    });
  });

  it("fails closed on stale declarations, overrides, duplicate keys, or unapproved dependencies", async () => {
    const original = '{"dependencies":{"next":"16.2.3"}}';
    const plan = await planFixture(original);
    for (const text of [
      '{"dependencies":{"next":"16.2.3","@frontspan/core":"0.3.0"}}',
      '{"dependencies":{"next":"16.2.3"},"overrides":{"@frontspan/core":"0.4.2"}}',
      '{"dependencies":{"next":"16.2.3"},"dependencies":{"next":"16.2.3"}}',
    ])
      expect(previewManifestAdditions(text, plan)).toEqual({
        ok: false,
        reason: "manifest-conflict",
      });
    expect(
      previewManifestAdditions(original, {
        ...plan,
        dependencies: [{ ...plan.dependencies[0], package: "react" }],
      }),
    ).toMatchObject({ ok: false });
    expect(
      previewManifestAdditions(original, { ...plan, status: "blocked" }),
    ).toMatchObject({ ok: false });
  });
});
