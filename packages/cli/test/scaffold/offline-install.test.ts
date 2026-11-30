import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import {
  applyCreation,
  previewCreation,
} from "../../src/scaffold/exclusive-create.mjs";
import { runScaffold } from "../../src/scaffold/service.js";
import { approvals, put, sandbox } from "./fixtures.js";

const run = promisify(execFile);

// Only disposable local fixtures are passed to these subprocesses. Neither the
// CLI nor the scaffold adapter invokes a package manager or consumes its output.
it.skipIf(process.platform === "win32").each(["npm", "pnpm"] as const)(
  "verifies a local artifact with %s and preserves created config when installation fails",
  async (manager) => {
    const source = await sandbox();
    const installed = await sandbox();
    const failed = await sandbox();
    const packageName = "frontspan-synthetic-scaffold-fixture";
    const version = "1.0.0";
    const archive = `${packageName}-${version}.tgz`;
    const lifecycle = `node -e "require('node:fs').writeFileSync('lifecycle-ran','fixture')"`;
    const env = {
      PATH: process.env.PATH,
      HOME: source,
      CI: "1",
      npm_config_offline: "true",
      npm_config_ignore_scripts: "true",
      npm_config_userconfig: join(source, "npmrc"),
      npm_config_globalconfig: join(source, "global-npmrc"),
      npm_config_cache: join(source, "npm-cache"),
      XDG_CONFIG_HOME: join(source, "config"),
      XDG_CACHE_HOME: join(source, "cache"),
      COREPACK_ENABLE_NETWORK: "0",
      COREPACK_ENABLE_AUTO_PIN: "0",
    };
    const options = { env, timeout: 12_000, maxBuffer: 256 * 1024 };
    await put(
      source,
      "package.json",
      JSON.stringify({
        name: packageName,
        version,
        scripts: { prepack: lifecycle, install: lifecycle },
      }),
    );
    await put(source, "index.js", 'exports.name = "synthetic";\n');
    await run(
      "npm",
      [
        "pack",
        "--offline",
        "--ignore-scripts",
        "--pack-destination",
        installed,
      ],
      { ...options, cwd: source },
    );
    await expect(access(join(source, "lifecycle-ran"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    const approvedText =
      '{"schemaVersion":1,"project":{"name":"synthetic-catalog"}}\n';
    const manifest = JSON.stringify({
      name: "synthetic-scaffold-consumer",
      private: true,
      scripts: { postinstall: lifecycle },
      dependencies: { [packageName]: `file:./${archive}` },
    });
    for (const root of [installed, failed]) {
      await put(root, "package.json", manifest);
      const request = {
        root,
        operation: "init" as const,
        files: [{ path: "frontspan.config.json" as const, text: approvedText }],
        inspectRevision: async () => `sha256:${"a".repeat(64)}`,
      };
      const preview = await previewCreation(request);
      if (!preview.ok) throw new Error("Expected a creation plan for fixture");
      expect(await applyCreation(request, preview.planDigest)).toMatchObject({
        ok: true,
      });
    }
    const args = [
      "install",
      "--offline",
      "--ignore-scripts",
      ...(manager === "npm"
        ? ["--no-audit", "--no-fund"]
        : ["--no-frozen-lockfile", "--store-dir", join(source, "pnpm-store")]),
    ];
    await run(manager, args, { ...options, cwd: installed });
    const installedPackage = join(installed, "node_modules", packageName);
    expect(
      JSON.parse(
        await readFile(join(installedPackage, "package.json"), "utf8"),
      ),
    ).toMatchObject({ name: packageName, version });
    for (const root of [installed, installedPackage])
      await expect(access(join(root, "lifecycle-ran"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    // Let the real package-manager failure propagate through the scaffold
    // service using only disposable projects. The failure target has no tarball.
    const scaffoldRoot = await sandbox();
    await put(
      scaffoldRoot,
      "package.json",
      '{"name":"synthetic-app","dependencies":{"next":"16.2.3"}}',
    );
    await put(scaffoldRoot, "app/layout.tsx", "synthetic layout");
    await put(
      scaffoldRoot,
      "node_modules/next/package.json",
      '{"name":"next","version":"16.2.3"}',
    );
    const approvedArchive = join(installed, archive);
    const artifactDigest = `sha256:${createHash("sha256")
      .update(await readFile(approvedArchive))
      .digest("hex")}`;
    const fixtureOptions = {
      approvedInputs: approvals,
      fixtureInstall: {
        manager,
        artifactDigest,
        consent: true,
        verify: async () => {
          const current = `sha256:${createHash("sha256")
            .update(await readFile(approvedArchive))
            .digest("hex")}`;
          if (current !== artifactDigest)
            throw new Error("Synthetic artifact changed");
        },
        install: async () => {
          await put(scaffoldRoot, "frontspan.config.json", `${approvedText}\n`);
          await run(manager, args, { ...options, cwd: failed });
        },
      },
    };
    const request = {
      projectRoot: scaffoldRoot,
      operation: "init" as const,
      packageManager: manager,
      modules: [],
    };
    const evidence = async () => ({ evidence: [] });
    const preview = await runScaffold(request, evidence, fixtureOptions);
    const result = await runScaffold(
      { ...request, apply: true, approvedDigest: preview.planDigest },
      evidence,
      fixtureOptions,
    );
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
    expect(
      await readFile(join(scaffoldRoot, "frontspan.config.json"), "utf8"),
    ).toBe(`${approvedText}\n`);
    expect(await readFile(join(failed, "package.json"), "utf8")).toBe(manifest);
  },
  25_000,
);
