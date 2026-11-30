import { mkdir, rename, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { inspectProject } from "../../src/scaffold/inspect.js";
import { existing, manifest, put, sandbox } from "./fixtures.js";

const codes = (facts: Awaited<ReturnType<typeof inspectProject>>) =>
  facts.diagnostics.map(({ code }) => code);

const posix = process.platform !== "win32";

describe("inspectProject", () => {
  it("reports only selected local facts and does not consider lockfile contents or app config", async () => {
    const root = await existing();
    await put(root, "next.config.mjs", 'throw new Error("must never execute")');
    await put(root, ".env.local", "SECRET=synthetic-secret-value");
    await put(root, "frontspan.config.json", "synthetic-unread-config");
    const facts = await inspectProject(root);
    expect(facts).toMatchObject({
      target: "populated",
      workspace: "standalone",
      packageManager: "npm",
      lockfiles: ["npm"],
      nextVersion: "16.2.3",
      appDirectory: "app",
      src: "absent",
      config: "file",
      configDirectory: "absent",
      routePrefix: "absent",
      diagnostics: [],
    });
    expect(facts.frontspan["@frontspan/core"]).toMatchObject({
      declaration: "absent",
      installation: "absent",
    });
    const output = JSON.stringify(facts);
    for (const privateValue of [
      root,
      "synthetic-secret-value",
      "postinstall",
      "synthetic-unread-config",
      "opaque synthetic lock bytes",
    ])
      expect(output).not.toContain(privateValue);
    expect(await inspectProject(root)).toEqual(facts);
  });

  it("preserves both supported lockfiles and requires explicit selection when both exist", async () => {
    const root = await existing();
    await put(root, "pnpm-lock.yaml", "opaque");
    await manifest(root, { packageManager: "pnpm@11.29.0" });
    const ambiguous = await inspectProject(root);
    expect(ambiguous).toMatchObject({
      packageManager: null,
      lockfiles: ["npm", "pnpm"],
    });
    expect(codes(ambiguous)).toContain("MANAGER_AMBIGUOUS");
    expect(
      await inspectProject(root, { packageManager: "pnpm" }),
    ).toMatchObject({
      packageManager: "pnpm",
      lockfiles: ["npm", "pnpm"],
      diagnostics: [],
    });
    expect(
      codes(await inspectProject(root, { packageManager: "npm" })),
    ).toContain("MANAGER_CONFLICT");
  });

  it("does not treat overrides as authorization to convert a lockfile or ignore another manager", async () => {
    const root = await existing();
    expect(
      codes(await inspectProject(root, { packageManager: "pnpm" })),
    ).toContain("MANAGER_CONFLICT");
    await manifest(root, { packageManager: "pnpm@11.29.0" });
    expect(codes(await inspectProject(root))).toContain("MANAGER_CONFLICT");
    await put(root, "yarn.lock", "opaque");
    expect(
      codes(await inspectProject(root, { packageManager: "npm" })),
    ).toContain("MANAGER_UNSUPPORTED");
  });

  it("uses explicit or pinned manager when no lockfile is present, otherwise reports unknown", async () => {
    const root = await existing();
    await rm(join(root, "package-lock.json"));
    expect(codes(await inspectProject(root))).toContain("MANAGER_AMBIGUOUS");
    expect(await inspectProject(root, { packageManager: "npm" })).toMatchObject(
      { packageManager: "npm", lockfiles: [], diagnostics: [] },
    );
    await manifest(root, { packageManager: "pnpm@11.29.0+sha224.abc123" });
    expect(await inspectProject(root)).toMatchObject({
      packageManager: "pnpm",
      lockfiles: [],
      diagnostics: [],
    });
  });

  it("reports workspace ambiguity without selecting or reading an ancestor manifest", async () => {
    const root = await sandbox();
    await put(root, "package.json", "not JSON and not to be read");
    const child = join(root, "packages", "catalog");
    await manifest(child);
    await put(child, "package-lock.json", "opaque");
    await put(child, "app/layout.tsx", "synthetic layout");
    await put(
      child,
      "node_modules/next/package.json",
      '{"name":"next","version":"16.2.3"}',
    );
    const facts = await inspectProject(child);
    expect(facts.workspace).toBe("ambiguous");
    expect(codes(facts)).toEqual(["WORKSPACE_AMBIGUOUS"]);
    await manifest(child, { workspaces: ["packages/*"] });
    await rm(join(root, "package.json"));
    expect(codes(await inspectProject(child))).toContain("WORKSPACE_AMBIGUOUS");
    await manifest(child);
    await put(child, "pnpm-workspace.yaml", "packages: ['packages/*']");
    expect(codes(await inspectProject(child))).toContain("WORKSPACE_AMBIGUOUS");
  });

  it("does not assume standalone outside the bounded ancestor probe", async () => {
    const root = await sandbox();
    const deep = join(root, ...Array<string>(18).fill("nested"));
    await mkdir(deep, { recursive: true });
    expect(await inspectProject(deep)).toMatchObject({
      target: "empty",
      workspace: "ambiguous",
      diagnostics: [{ code: "WORKSPACE_AMBIGUOUS" }],
    });
  });

  it("recognizes the src layout and reports Pages Router and competing layouts", async () => {
    const root = await existing();
    await mkdir(join(root, "src"));
    await rename(join(root, "app"), join(root, "src/app"));
    expect(await inspectProject(root)).toMatchObject({
      appDirectory: "src/app",
      src: "directory",
      diagnostics: [],
    });
    await mkdir(join(root, "app"));
    expect(codes(await inspectProject(root))).toContain("ROUTER_UNSUPPORTED");
    await rm(join(root, "app"), { recursive: true });
    await rename(join(root, "src/app"), join(root, "src/pages"));
    expect(codes(await inspectProject(root))).toContain("ROUTER_UNSUPPORTED");
  });

  it.each(["15.4.0", "16.0.1", "16.3.0-canary.1", "16.2.3\u2028"])(
    "blocks an unsupported or inconsistent installed Next version %s",
    async (version) => {
      const root = await existing();
      await put(
        root,
        "node_modules/next/package.json",
        JSON.stringify({ name: "next", version }),
      );
      expect(codes(await inspectProject(root))).toContain("NEXT_UNSUPPORTED");
    },
  );

  it("blocks a Next override without disclosing raw selectors or values", async () => {
    const root = await existing();
    await manifest(root, {
      overrides: { next: "file:/synthetic/private/override" },
    });
    const facts = await inspectProject(root);
    expect(codes(facts)).toContain("NEXT_UNSUPPORTED");
    expect(JSON.stringify(facts)).not.toContain("/synthetic/private/override");
  });

  it("reports unknown BFF route ownership when app enumeration hits its bound", async () => {
    const root = await existing();
    await Promise.all(
      Array.from({ length: 65 }, (_, index) =>
        put(root, `app/synthetic-${index}.tsx`, "fixture"),
      ),
    );
    expect(await inspectProject(root)).toMatchObject({
      appDirectory: "app",
      routePrefix: "unsafe",
      diagnostics: [],
    });
  });

  it("rejects alias, peer-only, conflicting, missing, or mismatched Next evidence", async () => {
    const root = await existing();
    for (const fields of [
      { dependencies: { next: "npm:other-next@16.2.3" } },
      { dependencies: {}, peerDependencies: { next: "16.2.3" } },
      { optionalDependencies: { next: "16.2.3" } },
    ]) {
      await manifest(root, fields);
      expect(codes(await inspectProject(root))).toContain("NEXT_UNSUPPORTED");
    }
    await manifest(root);
    await put(
      root,
      "node_modules/next/package.json",
      '{"name":"not-next","version":"16.2.3"}',
    );
    expect(codes(await inspectProject(root))).toContain("NEXT_UNSUPPORTED");
    await rm(join(root, "node_modules/next"), { recursive: true });
    expect(codes(await inspectProject(root))).toContain("NEXT_UNSUPPORTED");
  });

  it.each([
    ["malformed JSON", '{"private-password-sentinel": '],
    ["duplicate escaped key", '{"dependencies":{},"depen\\u0064encies":{}}'],
    ["forbidden key", '{"dependencies":{"__proto__":"16.2.3"}}'],
    ["invalid dependency value", '{"dependencies":{"next":42}}'],
    ["non-object root", "[]"],
    [
      "excessive nesting",
      '{"nested":' + "[".repeat(66) + "0" + "]".repeat(66) + "}",
    ],
    ["excessive size", JSON.stringify({ nested: "[".repeat(256 * 1024) })],
    ["invalid UTF-8", new Uint8Array([0xc3, 0x28])],
  ] as const)(
    "fails closed on unreadable manifest: %s",
    async (_case, text) => {
      const root = await existing();
      await put(root, "package.json", text);
      const facts = await inspectProject(root);
      expect(codes(facts)).toContain("MANIFEST_INVALID");
      expect(JSON.stringify(facts)).not.toContain("private-password-sentinel");
    },
  );

  it("distinguishes absent, empty, and unknown targets without creating anything", async () => {
    const root = await sandbox();
    expect(await inspectProject(root)).toMatchObject({
      target: "empty",
      diagnostics: [],
    });
    expect(await inspectProject(join(root, "new"))).toMatchObject({
      target: "absent",
      diagnostics: [],
    });
    expect(await inspectProject(join(root, "missing", "new"))).toMatchObject({
      target: "unknown",
      diagnostics: [{ code: "ROOT_UNREADABLE" }],
    });
    await put(root, "not-directory", "opaque");
    expect(await inspectProject(join(root, "not-directory"))).toMatchObject({
      target: "unknown",
      diagnostics: [{ code: "ROOT_UNREADABLE" }],
    });
  });

  it.skipIf(!posix)(
    "accepts the local pnpm package-store shape but refuses arbitrary symlinked packages",
    async () => {
      const root = await existing();
      await rm(join(root, "package-lock.json"));
      await rm(join(root, "node_modules/next"), { recursive: true });
      await put(root, "pnpm-lock.yaml", "opaque");
      await put(
        root,
        "node_modules/.pnpm/next@16.2.3_react@19.2.3/node_modules/next/package.json",
        '{"name":"next","version":"16.2.3"}',
      );
      await symlink(
        ".pnpm/next@16.2.3_react@19.2.3/node_modules/next",
        join(root, "node_modules/next"),
      );
      await manifest(root, {
        dependencies: { next: "16.2.3", "@frontspan/core": "0.4.2" },
      });
      await put(
        root,
        "node_modules/.pnpm/@frontspan+core@0.4.2/node_modules/@frontspan/core/package.json",
        '{"name":"@frontspan/core","version":"0.4.2"}',
      );
      await mkdir(join(root, "node_modules/@frontspan"));
      await symlink(
        "../.pnpm/@frontspan+core@0.4.2/node_modules/@frontspan/core",
        join(root, "node_modules/@frontspan/core"),
      );
      expect(await inspectProject(root)).toMatchObject({
        packageManager: "pnpm",
        nextVersion: "16.2.3",
        diagnostics: [],
        frontspan: {
          "@frontspan/core": {
            installation: "present",
            installedVersion: "0.4.2",
          },
        },
      });
      const external = await sandbox();
      await put(external, "package.json", '{"name":"next","version":"16.2.3"}');
      await rm(join(root, "node_modules/next"));
      await symlink(external, join(root, "node_modules/next"));
      expect(await inspectProject(root)).toMatchObject({
        nextVersion: null,
        diagnostics: [{ code: "NEXT_UNSUPPORTED" }],
      });
      await rm(join(root, "node_modules/next"));
      await put(
        external,
        "node_modules/next/package.json",
        '{"name":"next","version":"16.2.3"}',
      );
      await symlink(external, join(root, "node_modules/.pnpm/linked"));
      await symlink(
        ".pnpm/linked/node_modules/next",
        join(root, "node_modules/next"),
      );
      expect(await inspectProject(root)).toMatchObject({
        nextVersion: null,
        diagnostics: [{ code: "NEXT_UNSUPPORTED" }],
      });
    },
  );

  it.skipIf(!posix)(
    "rejects symlinked roots, manifests, marker paths and source layout without leaking locations",
    async () => {
      const root = await existing();
      const external = await sandbox();
      await put(external, "package.json", '{"name":"synthetic-external"}');
      await symlink(root, join(external, "alias"));
      expect(codes(await inspectProject(join(external, "alias")))).toEqual([
        "ROOT_UNREADABLE",
      ]);
      await rm(join(root, "package.json"));
      await symlink(join(external, "package.json"), join(root, "package.json"));
      await symlink(
        join(external, "package.json"),
        join(root, "pnpm-lock.yaml"),
      );
      await symlink(external, join(root, "src"));
      await symlink(
        join(external, "package.json"),
        join(root, "frontspan.config.json"),
      );
      const facts = await inspectProject(root);
      expect(codes(facts)).toEqual(
        expect.arrayContaining([
          "MANIFEST_INVALID",
          "MANAGER_UNSUPPORTED",
          "LAYOUT_UNSAFE",
        ]),
      );
      expect(facts.config).toBe("unsafe");
      expect(JSON.stringify(facts)).not.toContain(external);
    },
  );
});
