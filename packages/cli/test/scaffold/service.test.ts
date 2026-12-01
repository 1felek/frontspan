import {
  cp,
  lstat,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
} from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  runScaffold,
  type ScaffoldServiceRequest,
} from "../../src/scaffold/service.js";
import { approvals, existing, put, sandbox } from "./fixtures.js";

const noPresets = async () => ({ evidence: [] });
const fixture = { approvedInputs: approvals };
const read = (root: string, path: string) => readFile(join(root, path), "utf8");
const init = (projectRoot: string): ScaffoldServiceRequest => ({
  operation: "init",
  projectRoot,
  modules: [],
});
const posix = process.platform !== "win32";

it.skipIf(!posix).each([
  [
    "replaced target with identical contents",
    async (root: string, parent: string) => {
      const original = join(parent, "original");
      await rename(root, original);
      await cp(original, root, { recursive: true });
    },
  ],
  [
    "new enclosing workspace marker",
    async (_root: string, parent: string) => {
      await put(parent, "pnpm-workspace.yaml", "packages: ['*']\n");
    },
  ],
  [
    "changed non-config template bytes",
    async (root: string) => {
      await put(root, "README.md", "divergent template bytes\n");
    },
  ],
  [
    "linked template entry with identical bytes",
    async (root: string, parent: string) => {
      await put(parent, "elsewhere.md", await read(root, "README.md"));
      await rm(join(root, "README.md"));
      await symlink(join(parent, "elsewhere.md"), join(root, "README.md"));
    },
  ],
  [
    "unexpected manager config",
    async (root: string) => {
      await put(root, ".npmrc", "ignore-scripts=false\n");
    },
  ],
] as const)(
  "does not dispatch installation after create with %s",
  async (_name, change) => {
    const parent = await sandbox();
    const projectRoot = join(parent, "synthetic-catalog");
    const request = {
      operation: "create" as const,
      projectRoot,
      projectName: "synthetic-catalog",
      modules: [],
    };
    let checks = 0;
    const install = vi.fn(async () => {});
    const fixtureInstall = {
      manager: "npm" as const,
      consent: true,
      artifactDigest: `sha256:${"c".repeat(64)}`,
      install,
      verify: async () => {
        if (++checks === 3) await change(projectRoot, parent);
      },
    };
    const options = { ...fixture, fixtureInstall };
    const proposal = await runScaffold(request, noPresets, options);
    expect(proposal).toMatchObject({ status: "preview" });
    const result = await runScaffold(
      { ...request, apply: true, approvedDigest: proposal.planDigest },
      noPresets,
      options,
    );
    expect(result).toMatchObject({
      status: "partial",
      diagnostics: [{ code: "SCAFFOLD_INSTALL_UNAVAILABLE" }],
      data: {
        steps: [
          { step: "create", state: "completed" },
          { step: "install", state: "failed" },
        ],
      },
    });
    expect(install).not.toHaveBeenCalled();
    expect(
      JSON.parse(await read(projectRoot, "frontspan.config.json")),
    ).toMatchObject({ project: { name: "synthetic-catalog" } });
  },
);

it.skipIf(!posix).each([
  ["@synthetic/my-app", "my-app"],
  ["fixtures.catalog_app", "fixtures-catalog-app"],
  ["2-synthetic", "project-2-synthetic"],
  [undefined, "frontspan-project"],
] as const)(
  "initializes an existing package named %s without renaming it",
  async (name, projectSlug) => {
    const root = await existing();
    const request = init(root);
    await put(
      root,
      "package.json",
      JSON.stringify({ name, dependencies: { next: "16.2.3" } }),
    );
    const proposal = await runScaffold(request, noPresets, fixture);
    expect(proposal).toMatchObject({ status: "preview" });
    expect(
      await runScaffold(
        { ...request, apply: true, approvedDigest: proposal.planDigest },
        noPresets,
        fixture,
      ),
    ).toMatchObject({ status: "applied" });
    const installed = JSON.parse(await read(root, "package.json"));
    expect(installed.name).toBe(name);
    expect(Object.hasOwn(installed, "name")).toBe(name !== undefined);
    expect(JSON.parse(await read(root, "frontspan.config.json"))).toMatchObject(
      { project: { name: projectSlug } },
    );
  },
);

it.skipIf(!posix)(
  "does not replace the manifest if lockfile bytes diverge between apply steps",
  async () => {
    const root = await existing();
    const request = init(root);
    const before = await read(root, "package.json");
    const proposal = await runScaffold(request, noPresets, fixture);
    let verifications = 0;
    const verifyInstall = async () => {
      if (++verifications === 4)
        await put(root, "package-lock.json", "later user change\n");
    };
    const result = await runScaffold(
      { ...request, apply: true, approvedDigest: proposal.planDigest },
      async () => ({ evidence: [], verifyInstall }),
      fixture,
    );
    expect(result).toMatchObject({
      status: "partial",
      diagnostics: [{ code: "SCAFFOLD_PARTIAL" }],
      data: {
        steps: [
          { step: "create", state: "completed" },
          { step: "manifest", state: "failed" },
        ],
      },
    });
    expect(await read(root, "package.json")).toBe(before);
    expect(await read(root, "package-lock.json")).toBe("later user change\n");
    expect(JSON.parse(await read(root, "frontspan.config.json"))).toMatchObject(
      { schemaVersion: 1 },
    );
  },
);

it.skipIf(!posix)(
  "preflights manifest staging conflicts before creating config",
  async () => {
    const root = await existing();
    const request = init(root);
    const proposal = await runScaffold(request, noPresets, fixture);
    await put(root, ".frontspan-manifest-write/handwritten", "keep me\n");
    expect(
      await runScaffold(
        { ...request, apply: true, approvedDigest: proposal.planDigest },
        noPresets,
        fixture,
      ),
    ).toMatchObject({
      status: "blocked",
      diagnostics: [{ code: "SCAFFOLD_CONFLICT" }],
    });
    await expect(
      lstat(join(root, "frontspan.config.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await read(root, ".frontspan-manifest-write/handwritten")).toBe(
      "keep me\n",
    );
  },
);

it.skipIf(!posix)(
  "does not report an install attempt when final artifact verification blocks a no-op add",
  async () => {
    const root = await existing();
    await put(
      root,
      "package.json",
      JSON.stringify({
        dependencies: { next: "16.2.3", "@frontspan/core": "0.4.2" },
        devDependencies: { "@frontspan/cli": "0.4.2" },
      }),
    );
    const config =
      '{"schemaVersion":1,"project":{"name":"synthetic-catalog"}}\n';
    await put(root, "frontspan.config.json", config);
    const request: ScaffoldServiceRequest = {
      operation: "add",
      projectRoot: root,
      modules: ["core"],
    };
    const install = vi.fn(async () => {});
    let verifications = 0;
    const fixtureInstall = {
      manager: "npm" as const,
      consent: true,
      artifactDigest: `sha256:${"a".repeat(64)}`,
      install,
      verify: async () => {
        if (++verifications === 3) throw new Error("artifact diverged");
      },
    };
    const proposal = await runScaffold(request, noPresets, {
      ...fixture,
      fixtureInstall,
    });
    const result = await runScaffold(
      { ...request, apply: true, approvedDigest: proposal.planDigest },
      noPresets,
      { ...fixture, fixtureInstall },
    );
    expect(result).toMatchObject({
      status: "blocked",
      diagnostics: [{ code: "SCAFFOLD_INSTALL_UNAVAILABLE" }],
      data: { steps: [{ step: "install", state: "failed" }] },
    });
    expect(install).not.toHaveBeenCalled();
    expect(await read(root, "frontspan.config.json")).toBe(config);
  },
);

it.skipIf(!posix)(
  "replans across invocations and binds existing manifest, locks, and creation bytes before any writes",
  async () => {
    const root = await existing();
    const request = init(root);
    const before = await read(root, "package.json");
    const proposal = await runScaffold(request, noPresets, fixture);
    expect(proposal).toMatchObject({
      status: "preview",
      data: {
        steps: [
          { step: "create", state: "planned" },
          { step: "manifest", state: "planned" },
        ],
      },
    });
    expect(await runScaffold(request, noPresets, fixture)).toEqual(proposal);
    expect(JSON.stringify(proposal)).not.toMatch(
      /synthetic-do-not-run|opaque synthetic lock bytes/u,
    );
    expect(JSON.stringify(proposal)).not.toContain(root);
    expect(
      await runScaffold(
        { ...request, approvedDigest: proposal.planDigest },
        noPresets,
        fixture,
      ),
    ).toMatchObject({
      status: "blocked",
      diagnostics: [{ code: "SCAFFOLD_APPROVAL_REQUIRED" }],
    });

    await put(root, "package-lock.json", "changed synthetic lock bytes");
    expect(
      await runScaffold(
        { ...request, apply: true, approvedDigest: proposal.planDigest },
        noPresets,
        fixture,
      ),
    ).toMatchObject({
      status: "blocked",
      diagnostics: [{ code: "SCAFFOLD_STALE_PLAN" }],
    });
    await expect(
      lstat(join(root, "frontspan.config.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await read(root, "package.json")).toBe(before);

    const fresh = await runScaffold(request, noPresets, fixture);
    expect(
      await runScaffold(
        { ...request, apply: true, approvedDigest: fresh.planDigest },
        noPresets,
        fixture,
      ),
    ).toMatchObject({
      status: "applied",
      data: {
        created: ["frontspan.config.json"],
        steps: [
          { step: "create", state: "completed" },
          { step: "manifest", state: "completed" },
        ],
      },
    });
    const manifest = await read(root, "package.json");
    expect(JSON.parse(manifest)).toMatchObject({
      dependencies: { next: "^16.1.0", "@frontspan/core": "0.4.2" },
      devDependencies: { "@frontspan/cli": "0.4.2" },
      scripts: { postinstall: "synthetic-do-not-run" },
    });
    expect(
      manifest
        .replace('\n    "@frontspan/core": "0.4.2",', "")
        .replace(
          '\n  "devDependencies": {\n    "@frontspan/cli": "0.4.2"\n  },',
          "",
        ),
    ).toBe(before);
  },
);

it.skipIf(!posix)(
  "creates a synthetic template only at the reviewed target and blocks a concurrent collision",
  async () => {
    const parent = await sandbox();
    const request: ScaffoldServiceRequest = {
      operation: "create",
      projectRoot: join(parent, "synthetic-catalog"),
      projectName: "synthetic-catalog",
      modules: [],
    };
    const preview = await runScaffold(request, noPresets, fixture);
    expect(preview).toMatchObject({ status: "preview" });
    expect(await readdir(parent)).toEqual([]);
    await put(request.projectRoot, "README.md", "handwritten\n");
    const result = await runScaffold(
      { ...request, apply: true, approvedDigest: preview.planDigest },
      noPresets,
      fixture,
    );
    expect(result).toMatchObject({
      status: "blocked",
      diagnostics: expect.arrayContaining([
        expect.objectContaining({ code: "TARGET_NOT_EMPTY" }),
      ]),
    });
    expect(await read(request.projectRoot, "README.md")).toBe("handwritten\n");
    expect(await readdir(request.projectRoot)).toEqual(["README.md"]);
  },
);

it.skipIf(!posix)(
  "routes existing authored replacements through the core writer with fresh evidence and a retained receipt",
  async () => {
    const root = await existing();
    const before =
      '{"schemaVersion":1,"project":{"name":"synthetic-catalog"},"modules":{"validation":false}}\n';
    await put(root, "frontspan.config.json", before);
    const request: ScaffoldServiceRequest = {
      operation: "add",
      projectRoot: root,
      modules: ["query"],
    };
    const verifyInstall = vi.fn(async () => {});
    const load = vi.fn(async () => ({ evidence: [], verifyInstall }));
    const proposal = await runScaffold(request, load, fixture);
    expect(proposal).toMatchObject({
      status: "preview",
      data: {
        steps: [
          { step: "config", state: "planned" },
          { step: "manifest", state: "planned" },
        ],
      },
    });
    expect(
      await runScaffold(
        { ...request, apply: true, approvedDigest: proposal.planDigest },
        load,
        fixture,
      ),
    ).toMatchObject({
      status: "blocked",
      diagnostics: [{ code: "SCAFFOLD_RECEIPT_REQUIRED" }],
    });
    expect(await read(root, "frontspan.config.json")).toBe(before);
    const retainConfigReceipt = vi.fn(async () => {});
    const result = await runScaffold(
      { ...request, apply: true, approvedDigest: proposal.planDigest },
      load,
      { ...fixture, retainConfigReceipt },
    );
    expect(result).toMatchObject({
      status: "applied",
      data: {
        steps: [
          { step: "config", state: "completed" },
          { step: "manifest", state: "completed" },
        ],
      },
    });
    expect(retainConfigReceipt).toHaveBeenCalledOnce();
    expect(
      await read(root, "frontspan.config.json").then(JSON.parse),
    ).toMatchObject({
      modules: { validation: false, query: true, codegen: true },
    });
    expect(load).toHaveBeenCalledWith(root);
    expect(verifyInstall.mock.calls.length).toBeGreaterThan(1);
    expect(JSON.stringify(result)).not.toMatch(/receipt|synthetic-catalog/u);
  },
);

it.skipIf(!posix)(
  "rejects unavailable evidence without creating files and does not infer release pins",
  async () => {
    const root = await existing();
    expect(await runScaffold(init(root), noPresets)).toMatchObject({
      status: "blocked",
      diagnostics: expect.arrayContaining([
        expect.objectContaining({ code: "PACKAGE_UNAVAILABLE" }),
      ]),
    });
    const fail = async () => {
      throw new Error("sensitive provider details");
    };
    const result = await runScaffold(init(root), fail, fixture);
    expect(result).toMatchObject({
      status: "blocked",
      diagnostics: [{ code: "SCAFFOLD_PRESET_EVIDENCE" }],
    });
    expect(JSON.stringify(result)).not.toContain("sensitive provider details");
    await expect(
      lstat(join(root, "frontspan.config.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.skipIf(!posix)(
  "reports partial fixture installation and preserves completed or divergent bytes",
  async () => {
    const root = await existing();
    const request = init(root);
    const install = vi.fn(async () => {
      await put(root, "frontspan.config.json", "divergent synthetic edit\n");
      await put(
        root,
        "node_modules/synthetic-partial/file",
        "partially installed fixture",
      );
      throw new Error("installer log with a private location");
    });
    const fixtureInstall = {
      manager: "npm" as const,
      artifactDigest: `sha256:${"a".repeat(64)}`,
      consent: false,
      verify: async () => {},
      install,
    };
    const proposal = await runScaffold(request, noPresets, {
      ...fixture,
      fixtureInstall,
    });
    const apply = {
      ...request,
      apply: true,
      approvedDigest: proposal.planDigest,
    };
    expect(
      await runScaffold(apply, noPresets, { ...fixture, fixtureInstall }),
    ).toMatchObject({
      status: "blocked",
      diagnostics: [{ code: "SCAFFOLD_INSTALL_CONSENT" }],
    });
    expect(install).not.toHaveBeenCalled();
    const result = await runScaffold(apply, noPresets, {
      ...fixture,
      fixtureInstall: { ...fixtureInstall, consent: true },
    });
    expect(result).toMatchObject({
      status: "partial",
      diagnostics: [{ code: "SCAFFOLD_INSTALL_PARTIAL" }],
      data: {
        steps: [
          { step: "create", state: "completed" },
          { step: "manifest", state: "completed" },
          { step: "install", state: "failed" },
        ],
      },
    });
    expect(install).toHaveBeenCalledOnce();
    expect(await read(root, "frontspan.config.json")).toBe(
      "divergent synthetic edit\n",
    );
    expect(await read(root, "node_modules/synthetic-partial/file")).toBe(
      "partially installed fixture",
    );
    expect(JSON.stringify(result)).not.toContain("installer log");
  },
);
