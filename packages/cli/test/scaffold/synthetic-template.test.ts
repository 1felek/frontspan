import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { loadEffectiveConfig } from "@frontspan/core/config";
import { expect, it } from "vitest";
import {
  applyCreation,
  previewCreation,
} from "../../src/scaffold/exclusive-create.mjs";
import { inspectProject } from "../../src/scaffold/inspect.js";
import { planScaffold } from "../../src/scaffold/plan.js";
import { materializeScaffoldCreation } from "../../src/scaffold/synthetic-template.js";
import { approvals, existing, sandbox } from "./fixtures.js";

it.skipIf(process.platform === "win32")(
  "binds the synthetic template and loads the created root with core",
  async () => {
    const parent = await sandbox();
    const root = join(parent, "synthetic-catalog");
    const preview = planScaffold(
      await inspectProject(root),
      { operation: "create", modules: [] },
      approvals,
    );
    const files = materializeScaffoldCreation(preview, "synthetic-catalog");
    if (!files) throw new Error("Expected materialized fixture");
    expect(materializeScaffoldCreation(preview, "synthetic-catalog")).toEqual(
      files,
    );
    expect(materializeScaffoldCreation(preview, "../escape")).toBeNull();
    expect(
      materializeScaffoldCreation(
        { ...preview, templateVersion: "9.0.0" },
        "synthetic-catalog",
      ),
    ).toBeNull();
    expect(files.map(({ path }) => path)).toEqual(
      preview.files.map(({ path }) => path),
    );
    const request = {
      root,
      operation: "create" as const,
      files,
      inspectRevision: async () => `sha256:${"a".repeat(64)}`,
    };
    const proposal = await previewCreation(request);
    if (!proposal.ok) throw new Error("Expected preview without writes");
    expect(await readdir(parent)).toEqual([]);
    expect(await applyCreation(request, proposal.planDigest)).toMatchObject({
      ok: true,
    });
    const manifest = JSON.parse(
      await readFile(join(root, "package.json"), "utf8"),
    );
    expect(manifest).toMatchObject({
      private: true,
      scripts: { dev: "next dev" },
      dependencies: { next: "16.2.3" },
    });
    expect(await loadEffectiveConfig(root, { evidence: [] })).toMatchObject({
      ok: true,
    });
  },
);

it("materializes only the initial config for an existing Next app", async () => {
  const root = await existing();
  const preview = planScaffold(
    await inspectProject(root),
    { operation: "init", modules: ["query"] },
    approvals,
  );
  const files = materializeScaffoldCreation(preview, "synthetic-catalog");
  expect(files?.map(({ path }) => path)).toEqual(["frontspan.config.json"]);
  expect(JSON.parse(files?.[0].text ?? "null")).toMatchObject({
    modules: { codegen: true, query: true, bff: false },
  });
});
