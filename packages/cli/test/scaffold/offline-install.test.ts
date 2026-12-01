import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, readFile, realpath, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { runScaffold } from "../../src/scaffold/service.js";
import { approvals, put, sandbox } from "./fixtures.js";

const run = promisify(execFile);
const digest = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
const dependencies = {
  next: "16.2.3",
  react: "19.2.3",
  "react-dom": "19.2.3",
  "@frontspan/core": "0.4.2",
};
const devDependencies = { "@frontspan/cli": "0.4.2" };
const pins = { ...dependencies, ...devDependencies };

// These stores, archives, locks and manager processes are test-only. The
// service receives a verified root, never shell text or user-controlled args.
it.skipIf(process.platform === "win32").each(["npm", "pnpm"] as const)(
  "%s completes and reports a partial failure in the reviewed scaffold directory",
  async (manager) => {
    const fixtures = await realpath(await sandbox());
    const lockProject = join(fixtures, "lock-fixture");
    const lifecycle = `node -e "require('node:fs').writeFileSync('lifecycle-ran','fixture')"`;
    const options = (label: string) => ({
      env: {
        PATH: process.env.PATH,
        HOME: fixtures,
        CI: "1",
        npm_config_offline: "true",
        npm_config_ignore_scripts: "true",
        npm_config_userconfig: join(fixtures, "npmrc"),
        npm_config_globalconfig: join(fixtures, "global-npmrc"),
        npm_config_cache: join(fixtures, `npm-cache-${label}`),
        XDG_CONFIG_HOME: join(fixtures, "config"),
        XDG_CACHE_HOME: join(fixtures, `cache-${label}`),
        COREPACK_ENABLE_NETWORK: "0",
        COREPACK_ENABLE_AUTO_PIN: "0",
      },
      timeout: 12_000,
      maxBuffer: 256 * 1024,
    });
    const flags = [
      "--offline",
      "--ignore-scripts",
      ...(manager === "npm" ? ["--no-audit", "--no-fund"] : []),
    ];
    const store = (label: string) =>
      manager === "pnpm"
        ? ["--store-dir", join(fixtures, `pnpm-store-${label}`)]
        : [];
    const archives = new Map<string, { path: string; hash: string }>();
    for (const [name, version] of Object.entries(pins)) {
      const prefix = name.replace(/^@/u, "").replace("/", "-");
      const source = join(fixtures, prefix);
      const archive = join(fixtures, `${prefix}-${version}.tgz`);
      await put(
        source,
        "package.json",
        JSON.stringify({
          name,
          version,
          scripts: { prepack: lifecycle, install: lifecycle },
        }),
      );
      await put(source, "index.js", "exports.fixture = true;\n");
      await run(
        "npm",
        [
          "pack",
          "--offline",
          "--ignore-scripts",
          "--pack-destination",
          fixtures,
        ],
        { ...options("prepare"), cwd: source },
      );
      await expect(access(join(source, "lifecycle-ran"))).rejects.toMatchObject(
        { code: "ENOENT" },
      );
      archives.set(name, {
        path: archive,
        hash: digest(await readFile(archive)),
      });
    }
    const localSpecs = Object.fromEntries(
      [...archives].map(([name, { path }]) => [
        name,
        `file:./artifacts/${basename(path)}`,
      ]),
    );
    // The fixture stages an explicitly approved pnpm resolution file after
    // dispatch. Include only the target root, no workspace members.
    const managerConfig =
      manager === "pnpm"
        ? `packages: []\noverrides:\n${Object.entries(localSpecs)
            .map(
              ([name, spec]) =>
                `  ${JSON.stringify(name)}: ${JSON.stringify(spec)}\n`,
            )
            .join("")}`
        : null;
    const copyArtifacts = async (root: string) => {
      for (const { path, hash } of archives.values()) {
        const bytes = await readFile(path);
        if (digest(bytes) !== hash)
          throw new Error("Synthetic artifact changed");
        await put(root, `artifacts/${basename(path)}`, bytes);
      }
    };
    const npmSpecs = (names: string[]) =>
      Object.fromEntries(names.map((name) => [name, localSpecs[name]]));
    await copyArtifacts(lockProject);
    if (managerConfig)
      await put(lockProject, "pnpm-workspace.yaml", managerConfig);
    await put(
      lockProject,
      "package.json",
      JSON.stringify({
        name: "synthetic-target",
        private: true,
        dependencies: managerConfig
          ? dependencies
          : npmSpecs(Object.keys(dependencies)),
        devDependencies: managerConfig
          ? devDependencies
          : npmSpecs(Object.keys(devDependencies)),
      }),
    );
    await run(
      manager,
      [
        "install",
        ...flags,
        ...store("prepare"),
        ...(manager === "pnpm"
          ? ["--lockfile-only", "--no-frozen-lockfile"]
          : ["--package-lock-only"]),
      ],
      { ...options("prepare"), cwd: lockProject },
    );
    const lockfile = manager === "npm" ? "package-lock.json" : "pnpm-lock.yaml";
    const localLock = await readFile(join(lockProject, lockfile), "utf8");
    // For npm ci keep its integrity-checked local resolutions and set the
    // lock's root declaration to the exact synthetic template manifest pins.
    const parsed = managerConfig ? null : JSON.parse(localLock);
    if (parsed)
      Object.assign(parsed.packages[""], { dependencies, devDependencies });
    const lock = parsed ? `${JSON.stringify(parsed, null, 2)}\n` : localLock;
    const artifactDigest = `sha256:${digest(JSON.stringify([lock, managerConfig, [...archives.values()].map(({ hash }) => hash)]))}`;
    const approvedInputs = {
      ...approvals,
      template: { ...approvals.template, packageManager: manager },
    };
    for (const label of ["success", "failure"] as const) {
      const projectRoot = join(fixtures, label);
      const request = {
        operation: "create" as const,
        projectRoot,
        projectName: "synthetic-target",
        packageManager: manager,
        modules: [],
      };
      const evidence = async () => ({ evidence: [] });
      let dispatches = 0;
      let reviewedManifest: string | undefined;
      let installError: unknown;
      const fixtureInstall = {
        manager,
        artifactDigest,
        consent: true,
        verify: async () => {
          for (const { path, hash } of archives.values())
            if (digest(await readFile(path)) !== hash)
              throw new Error("Synthetic artifact changed");
        },
        install: async (verifiedRoot: string) => {
          expect(verifiedRoot).toBe(projectRoot);
          dispatches++;
          reviewedManifest = await readFile(
            join(verifiedRoot, "package.json"),
            "utf8",
          );
          await expect(
            access(join(verifiedRoot, "pnpm-workspace.yaml")),
          ).rejects.toMatchObject({ code: "ENOENT" });
          await copyArtifacts(verifiedRoot);
          await put(verifiedRoot, lockfile, lock);
          if (managerConfig)
            await put(verifiedRoot, "pnpm-workspace.yaml", managerConfig);

          const missing = archives.get("@frontspan/cli")?.path;
          if (!missing) throw new Error("Missing synthetic fixture definition");
          if (label === "failure")
            await rm(join(verifiedRoot, "artifacts", basename(missing)));
          try {
            await run(
              manager,
              manager === "npm"
                ? ["ci", ...flags]
                : ["install", ...flags, ...store(label), "--frozen-lockfile"],
              { ...options(label), cwd: verifiedRoot },
            );
          } catch (error) {
            installError = error;
            throw error;
          }
        },
      };
      const serviceOptions = { approvedInputs, fixtureInstall };
      const preview = await runScaffold(request, evidence, serviceOptions);
      expect(preview).toMatchObject({ status: "preview" });
      await expect(access(projectRoot)).rejects.toMatchObject({
        code: "ENOENT",
      });
      const result = await runScaffold(
        { ...request, apply: true, approvedDigest: preview.planDigest },
        evidence,
        serviceOptions,
      );
      if (label === "success") {
        if (installError)
          throw new Error(
            `Synthetic installation failed: ${String((installError as { stdout?: string }).stdout ?? installError)}`,
            { cause: installError },
          );
        expect(result).toMatchObject({
          status: "applied",
          data: {
            steps: [
              { step: "create", state: "completed" },
              { step: "install", state: "completed" },
            ],
          },
        });
        for (const [name, version] of Object.entries(pins)) {
          const installed = join(projectRoot, "node_modules", name);
          expect(
            JSON.parse(await readFile(join(installed, "package.json"), "utf8")),
          ).toMatchObject({ name, version });
          await expect(
            access(join(installed, "lifecycle-ran")),
          ).rejects.toMatchObject({ code: "ENOENT" });
        }
      } else {
        expect(installError).toMatchObject({ code: expect.any(Number) });
        expect(result).toMatchObject({
          status: "partial",
          diagnostics: [{ code: "SCAFFOLD_INSTALL_PARTIAL" }],
          data: {
            steps: [
              { step: "create", state: "completed" },
              { step: "install", state: "failed" },
            ],
          },
        });
      }
      expect(dispatches).toBe(1);
      const actual = await readFile(join(projectRoot, "package.json"), "utf8");
      expect(actual).toBe(reviewedManifest);
      expect(JSON.parse(actual)).toMatchObject({
        dependencies,
        devDependencies,
        scripts: { dev: "next dev", build: "next build", start: "next start" },
      });
      expect(
        JSON.parse(
          await readFile(join(projectRoot, "frontspan.config.json"), "utf8"),
        ),
      ).toMatchObject({ project: { name: "synthetic-target" } });
      expect(await readFile(join(projectRoot, lockfile), "utf8")).toBe(lock);
      await expect(
        access(join(projectRoot, "lifecycle-ran")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    }
  },
  40_000,
);
