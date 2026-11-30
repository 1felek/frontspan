import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { inspectProject } from "../../src/scaffold/inspect.js";
import {
  planScaffold,
  type ApprovedTemplate,
} from "../../src/scaffold/plan.js";
import { approvals, existing, manifest, put, sandbox } from "./fixtures.js";

async function snapshot(root: string) {
  const entries = (
    await readdir(root, { recursive: true, withFileTypes: true })
  )
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  return Promise.all(
    [root, ...entries].map(async (path) => {
      const stat = await lstat(path);
      return [
        path,
        stat.ino,
        stat.mtimeMs,
        stat.ctimeMs,
        stat.isFile() ? await readFile(path) : null,
      ];
    }),
  );
}

describe("planScaffold", () => {
  it("previews the transitive closure deterministically without touching the existing app", async () => {
    const root = await existing();
    await put(root, "app/page.tsx", "synthetic handwritten page");
    const before = await snapshot(root);
    const request = {
      operation: "init",
      modules: ["query", "bff", "query", "validation"],
    } as const;
    const facts = await inspectProject(root);
    const plan = planScaffold(facts, request, approvals);
    expect(plan).toMatchObject({
      status: "preview",
      packageManager: "npm",
      preserveLockfiles: ["npm"],
      modules: ["core", "codegen", "query", "validation", "bff"],
      diagnostics: [],
      scripts: { action: "preserve" },
    });
    expect(plan.files).toEqual([
      { path: "frontspan.config.json", action: "create" },
      { path: "package.json", action: "review-dependencies" },
    ]);
    expect(plan.dependencies.map(({ package: name }) => name)).toEqual([
      "@frontspan/cli",
      "@frontspan/codegen",
      "@frontspan/core",
      "@frontspan/http",
      "@frontspan/next",
      "@frontspan/openapi",
      "@frontspan/query",
    ]);
    expect(
      plan.dependencies.every(
        (entry) => entry.action === "add" && entry.version === "0.4.2",
      ),
    ).toBe(true);
    expect(plan.instructions.join(" ")).toContain("QueryClient provider");
    expect(plan.instructions.join(" ")).toContain("app/api/frontspan");
    expect(
      JSON.stringify(
        planScaffold(
          facts,
          { ...request, modules: ["validation", "bff", "query"] },
          approvals,
        ),
      ),
    ).toBe(JSON.stringify(plan));
    expect(await snapshot(root)).toEqual(before);
    expect(JSON.stringify(plan)).not.toContain(root);
  });

  it("keeps exact declarations and does not rewrite app peer versions or expose private dependency specs", async () => {
    const root = await existing();
    await put(root, "frontspan.config.json", "not read by planning");
    await manifest(root, {
      dependencies: {
        next: "16.2.3",
        react: "19.2.3",
        "@frontspan/core": "0.4.2",
        unrelated: "file:/synthetic/private/sentinel",
      },
      devDependencies: { "@frontspan/cli": "0.4.2" },
    });
    await put(
      root,
      "node_modules/@frontspan/core/package.json",
      '{"name":"@frontspan/core","version":"0.4.2"}',
    );
    const plan = planScaffold(
      await inspectProject(root),
      { operation: "add", modules: ["bff"] },
      approvals,
    );
    expect(plan).toMatchObject({
      status: "preview",
      modules: ["core", "bff"],
      scripts: { action: "preserve" },
    });
    expect(plan.files).toContainEqual({
      path: "frontspan.config.json",
      action: "review-config-edit",
    });
    expect(plan.dependencies).toEqual([
      {
        package: "@frontspan/cli",
        section: "devDependencies",
        version: "0.4.2",
        action: "keep",
      },
      {
        package: "@frontspan/core",
        section: "dependencies",
        version: "0.4.2",
        action: "keep",
      },
      {
        package: "@frontspan/http",
        section: "dependencies",
        version: "0.4.2",
        action: "add",
      },
      {
        package: "@frontspan/next",
        section: "dependencies",
        version: "0.4.2",
        action: "add",
      },
    ]);
    expect(JSON.stringify(plan)).not.toMatch(
      /private\/sentinel|19\.2\.3|not read by planning/u,
    );
  });

  it.each([
    { dependencies: { next: "^16.1.0", "@frontspan/core": "^0.3.0" } },
    {
      dependencies: {
        next: "^16.1.0",
        "@frontspan/core": "file:/synthetic/private/core",
      },
    },
    {
      dependencies: { next: "^16.1.0", "@frontspan/core": "0.4.2" },
      optionalDependencies: { "@frontspan/core": "0.4.2" },
    },
    { devDependencies: { "@frontspan/core": "0.4.2" } },
  ])(
    "flags conflicting declarations instead of changing them: %p",
    async (fields) => {
      const root = await existing();
      await manifest(root, fields);
      const plan = planScaffold(
        await inspectProject(root),
        { operation: "init", modules: [] },
        approvals,
      );
      expect(plan.status).toBe("blocked");
      expect(plan.diagnostics).toContainEqual(
        expect.objectContaining({
          code: "PACKAGE_CONFLICT",
          subject: "@frontspan/core",
        }),
      );
      expect(plan.dependencies).toContainEqual(
        expect.objectContaining({
          package: "@frontspan/core",
          action: "conflict",
        }),
      );
      expect(JSON.stringify(plan)).not.toContain("/synthetic/private/core");
    },
  );

  it("blocks a mixed release without proposing updates outside the requested closure", async () => {
    const root = await existing();
    await manifest(root, {
      dependencies: { next: "16.2.3", "@frontspan/query": "0.3.0" },
    });
    const request = { operation: "init", modules: ["codegen"] } as const;
    const blocked = planScaffold(
      await inspectProject(root),
      request,
      approvals,
    );
    expect(blocked).toMatchObject({
      status: "blocked",
      diagnostics: [{ code: "PACKAGE_CONFLICT", subject: "@frontspan/query" }],
    });
    expect(blocked.dependencies.map((entry) => entry.package)).not.toContain(
      "@frontspan/query",
    );
    await manifest(root, {
      dependencies: { next: "16.2.3", "@frontspan/query": "0.4.2" },
    });
    expect(
      planScaffold(await inspectProject(root), request, approvals).status,
    ).toBe("preview");
  });

  it.each([
    { overrides: { "@frontspan/core": "0.3.0" } },
    {
      overrides: {
        "synthetic-parent": {
          "@frontspan/core@0.4.2": "file:/synthetic/private/override",
        },
      },
    },
    { pnpm: { overrides: { "synthetic-parent>@frontspan/core": "0.3.0" } } },
  ])("blocks a relevant dependency override", async (fields) => {
    const root = await existing();
    await manifest(root, fields);
    const plan = planScaffold(
      await inspectProject(root),
      { operation: "init", modules: [] },
      approvals,
    );
    expect(plan).toMatchObject({
      status: "blocked",
      diagnostics: [{ code: "PACKAGE_CONFLICT", subject: "@frontspan/core" }],
    });
    expect(plan.dependencies).toContainEqual(
      expect.objectContaining({
        package: "@frontspan/core",
        action: "conflict",
      }),
    );
    expect(JSON.stringify(plan)).not.toContain("/synthetic/private/override");
  });

  it("blocks on stale installed Frontspan versions or undeclared installed packages", async () => {
    const root = await existing();
    await manifest(root, {
      dependencies: { next: "16.2.3", "@frontspan/core": "0.4.2" },
    });
    await put(
      root,
      "node_modules/@frontspan/core/package.json",
      '{"name":"@frontspan/core","version":"0.0.0"}',
    );
    await put(
      root,
      "node_modules/@frontspan/cli/package.json",
      '{"name":"@frontspan/cli","version":"0.4.2"}',
    );
    const plan = planScaffold(
      await inspectProject(root),
      { operation: "init", modules: [] },
      approvals,
    );
    expect(plan.status).toBe("blocked");
    expect(plan.dependencies.map(({ action }) => action)).toEqual([
      "conflict",
      "conflict",
    ]);
  });

  it("blocks collisions and never treats existing config or route files as owned", async () => {
    const root = await existing();
    await put(root, "frontspan/notes.txt", "synthetic handwritten notes");
    const noConfig = await inspectProject(root);
    expect(
      planScaffold(noConfig, { operation: "init", modules: [] }, approvals),
    ).toMatchObject({
      status: "blocked",
      diagnostics: [{ code: "CONFIG_CONFLICT", subject: "frontspan" }],
    });
    expect(
      planScaffold(noConfig, { operation: "add", modules: ["bff"] }, approvals),
    ).toMatchObject({
      status: "blocked",
      diagnostics: [{ code: "CONFIG_REQUIRED" }],
    });
    await put(root, "frontspan.config.json", "synthetic user's file");
    await put(root, "app/api/frontspan/route.ts", "synthetic user route");
    const facts = await inspectProject(root);
    const init = planScaffold(
      facts,
      { operation: "init", modules: ["bff"] },
      approvals,
    );
    expect(init.status).toBe("blocked");
    expect(init.files).toContainEqual({
      path: "frontspan.config.json",
      action: "conflict",
    });
    expect(init.diagnostics.map(({ code }) => code)).toEqual([
      "CONFIG_CONFLICT",
      "ROUTE_CONFLICT",
    ]);
    const add = planScaffold(
      facts,
      { operation: "add", modules: ["bff"] },
      approvals,
    );
    expect(add.status).toBe("blocked");
    expect(add.files).toContainEqual({
      path: "frontspan.config.json",
      action: "review-config-edit",
    });
    expect(add.diagnostics.map(({ code }) => code)).toEqual(["ROUTE_CONFLICT"]);
    expect(await readFile(join(root, "frontspan.config.json"), "utf8")).toBe(
      "synthetic user's file",
    );
  });

  it.each([
    "(synthetic-group)/api/frontspan/route.ts",
    "api/(synthetic-group)/frontspan/route.ts",
    "api/[synthetic-segment]/route.ts",
  ])(
    "requires manual clearance for a possible nonliteral route conflict",
    async (route) => {
      const root = await existing();
      await put(root, `app/${route}`, "synthetic route");
      const facts = await inspectProject(root);
      expect(facts.routePrefix).toBe("unsafe");
      const plan = planScaffold(
        facts,
        { operation: "init", modules: ["bff"] },
        approvals,
      );
      expect(plan).toMatchObject({
        status: "blocked",
        diagnostics: [{ code: "ROUTE_CONFLICT", subject: "app/api/frontspan" }],
      });
      expect(JSON.stringify(plan)).not.toMatch(
        /synthetic-group|synthetic-segment/u,
      );
      expect(
        planScaffold(facts, { operation: "init", modules: [] }, approvals)
          .status,
      ).toBe("preview");
    },
  );

  it("does not infer approval or assume missing packages and modules are installable", async () => {
    const root = await existing();
    const facts = await inspectProject(root);
    const unavailable = planScaffold(facts, {
      operation: "init",
      modules: ["query", "synthetic-private-module"],
    });
    expect(unavailable.status).toBe("blocked");
    expect(unavailable.unavailableModules).toEqual([
      "core",
      "codegen",
      "query",
    ]);
    expect(
      unavailable.dependencies.every(
        ({ action, version }) => action === "unavailable" && version === null,
      ),
    ).toBe(true);
    expect(unavailable.diagnostics.map(({ code }) => code)).toEqual(
      expect.arrayContaining([
        "MODULE_UNKNOWN",
        "MODULE_UNAVAILABLE",
        "PACKAGE_UNAVAILABLE",
      ]),
    );
    expect(JSON.stringify(unavailable)).not.toContain(
      "synthetic-private-module",
    );
    const incoherent = planScaffold(
      facts,
      { operation: "init", modules: ["query"] },
      {
        release: {
          ...approvals.release,
          modules: ["core", "codegen"],
          packages: {
            ...approvals.release.packages,
            "@frontspan/query": "0.3.0",
          },
        },
      },
    );
    expect(incoherent).toMatchObject({
      status: "blocked",
      unavailableModules: ["query"],
    });
    expect(incoherent.dependencies).toContainEqual(
      expect.objectContaining({
        package: "@frontspan/query",
        action: "unavailable",
        version: null,
      }),
    );
  });

  it("shows a pinned create template for both an empty and missing target without creating files", async () => {
    const empty = await sandbox();
    const absent = join(empty, "synthetic-app");
    const request = { operation: "create", modules: [] } as const;
    const plan = planScaffold(await inspectProject(empty), request, approvals);
    expect(plan).toMatchObject({
      status: "preview",
      packageManager: "npm",
      templateVersion: "1.0.1",
      scripts: { action: "create", names: ["dev", "build", "start"] },
      modules: ["core"],
    });
    expect(plan.files).toEqual(
      [
        "README.md",
        "package.json",
        "tsconfig.json",
        "src/app/layout.tsx",
        "src/app/page.tsx",
        "frontspan.config.json",
      ].map((path) => ({ path, action: "create" })),
    );
    expect(plan.dependencies.slice(0, 3)).toEqual(
      ["next", "react", "react-dom"].map((name, index) => ({
        package: name,
        section: "dependencies",
        version: index === 0 ? "16.2.3" : "19.2.3",
        action: "add",
      })),
    );
    expect(
      planScaffold(await inspectProject(absent), request, approvals),
    ).toEqual(plan);
    expect(await readdir(empty)).toEqual([]);
  });

  it("blocks non-empty targets, mismatched managers, and missing or untrusted template metadata", async () => {
    const root = await existing();
    const request = { operation: "create", modules: [] } as const;
    const populated = planScaffold(
      await inspectProject(root),
      request,
      approvals,
    );
    expect(populated).toMatchObject({
      status: "blocked",
      diagnostics: [{ code: "TARGET_NOT_EMPTY" }],
      files: [],
    });
    const empty = await sandbox();
    const facts = await inspectProject(empty, { packageManager: "pnpm" });
    expect(planScaffold(facts, request, approvals)).toMatchObject({
      status: "blocked",
      packageManager: "pnpm",
      diagnostics: [{ code: "MANAGER_CONFLICT" }],
    });
    expect(
      planScaffold(facts, request, { release: approvals.release }),
    ).toMatchObject({
      status: "blocked",
      diagnostics: [{ code: "TEMPLATE_UNAVAILABLE" }],
    });
    const forged = {
      ...approvals.template,
      files: [...approvals.template.files, "../synthetic-escape"],
    } as ApprovedTemplate;
    const rejected = planScaffold(facts, request, {
      ...approvals,
      template: forged,
    });
    expect(rejected).toMatchObject({
      status: "blocked",
      files: [],
      diagnostics: [{ code: "TEMPLATE_UNAVAILABLE" }],
    });
    expect(JSON.stringify(rejected)).not.toContain("synthetic-escape");
  });
});
