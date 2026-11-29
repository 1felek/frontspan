import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach } from "vitest";
import type { ApprovedScaffoldInputs } from "../../src/scaffold/plan.js";

const temporary: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporary
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

export async function sandbox(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "frontspan-synthetic-scaffold-"));
  temporary.push(path);
  return path;
}

export async function put(
  root: string,
  name: string,
  text: string | Uint8Array,
): Promise<void> {
  const file = join(root, name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

export async function manifest(
  root: string,
  fields: Record<string, unknown> = {},
): Promise<void> {
  await put(
    root,
    "package.json",
    JSON.stringify({
      name: "synthetic-catalog",
      dependencies: { next: "^16.1.0", react: "19.2.3", "react-dom": "19.2.3" },
      scripts: { dev: "next dev", postinstall: "synthetic-do-not-run" },
      ...fields,
    }),
  );
}

export async function existing() {
  const root = await sandbox();
  await manifest(root);
  await put(root, "package-lock.json", "opaque synthetic lock bytes");
  await put(
    root,
    "node_modules/next/package.json",
    '{"name":"next","version":"16.2.3"}',
  );
  await put(root, "app/layout.tsx", "synthetic layout");
  return root;
}

// Test inputs only. These versions do not assert any published package exists.
export const approvals = {
  release: {
    version: "0.4.2",
    modules: ["core", "codegen", "query", "validation", "bff"],
    packages: {
      "@frontspan/cli": "0.4.2",
      "@frontspan/codegen": "0.4.2",
      "@frontspan/core": "0.4.2",
      "@frontspan/http": "0.4.2",
      "@frontspan/next": "0.4.2",
      "@frontspan/openapi": "0.4.2",
      "@frontspan/query": "0.4.2",
    },
  },
  template: {
    version: "1.0.1",
    packageManager: "npm",
    appDirectory: "src/app",
    files: [
      "src/app/page.tsx",
      "README.md",
      "package.json",
      "src/app/layout.tsx",
      "tsconfig.json",
    ],
    scripts: ["start", "dev", "build"],
    peers: { next: "16.2.3", react: "19.2.3", "react-dom": "19.2.3" },
  },
} as const satisfies ApprovedScaffoldInputs;
