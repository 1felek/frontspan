import { open, readFile, readdir, rename, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyCreation,
  previewCreation,
} from "../../src/scaffold/exclusive-create.mjs";
import { put, sandbox } from "./fixtures.js";

vi.mock("node:fs/promises", { spy: true });
afterEach(() => vi.restoreAllMocks());

const token = (byte: string) => `sha256:${byte.repeat(64)}`;
const requestFor = (root: string) => ({
  root,
  operation: "create" as const,
  files: [
    { path: "app/page.tsx" as const, text: "synthetic page\n" },
    { path: "README.md" as const, text: "synthetic readme\n" },
    { path: "frontspan.config.json" as const, text: '{"schemaVersion":1}\n' },
  ],
  inspectRevision: async () => token("a"),
});

async function approve(request: Parameters<typeof previewCreation>[0]) {
  const plan = await previewCreation(request);
  if (!plan.ok) throw new Error("Expected a valid synthetic plan");
  return plan.planDigest;
}

describe.skipIf(process.platform === "win32")(
  "exclusive scaffold creation",
  () => {
    it("is deterministic, redacted, and read-only until exact approval", async () => {
      const parent = await sandbox();
      const request = requestFor(join(parent, "synthetic-app"));
      const preview = await previewCreation(request);
      expect(preview).toEqual(
        await previewCreation({
          ...request,
          files: request.files.toReversed(),
        }),
      );
      expect(JSON.stringify(preview)).not.toMatch(
        /synthetic-app|synthetic page/u,
      );
      expect(await readdir(parent)).toEqual([]);
      expect(await applyCreation(request, "")).toMatchObject({
        ok: false,
        reason: "approval-required",
        created: [],
      });
      expect(await applyCreation(request, token("b"))).toMatchObject({
        ok: false,
        reason: "creation-conflict",
        created: [],
      });
      expect(await readdir(parent)).toEqual([]);
      const digest = await approve(request);
      expect(await applyCreation(request, digest)).toEqual({
        ok: true,
        createdTarget: true,
        verifyCreatedProject: expect.any(Function),
        created: ["README.md", "app/page.tsx", "frontspan.config.json"],
      });
      expect(await readFile(join(request.root, "app/page.tsx"), "utf8")).toBe(
        "synthetic page\n",
      );
      expect(await applyCreation(request, digest)).toMatchObject({
        ok: false,
        reason: "creation-conflict",
        created: [],
      });
    });

    it("binds approval to bytes, a freshly read revision, and the selected target identity", async () => {
      const root = await sandbox();
      let revision = token("a");
      const request = {
        ...requestFor(root),
        inspectRevision: async () => revision,
      };
      const digest = await approve(request);
      const [first] = request.files;
      expect(
        await applyCreation(
          { ...request, files: [{ ...first, text: "changed" }] },
          digest,
        ),
      ).toMatchObject({ ok: false });
      revision = token("b");
      expect(await applyCreation(request, digest)).toMatchObject({ ok: false });
      revision = token("a");
      const sibling = await sandbox();
      expect(
        await applyCreation({ ...request, root: sibling }, digest),
      ).toMatchObject({ ok: false });
      expect(await readdir(root)).toEqual([]);
      expect(await readdir(sibling)).toEqual([]);
    });

    it("never overwrites existing config or creates other files during init", async () => {
      const root = await sandbox();
      await put(root, "package.json", "synthetic handwritten manifest\n");
      const { files, ...base } = requestFor(root);
      const request = {
        ...base,
        operation: "init" as const,
        files: files.filter(({ path }) => path === "frontspan.config.json"),
      };
      await expect(
        previewCreation({ ...request, files }),
      ).resolves.toMatchObject({ ok: false });
      const digest = await approve(request);
      await put(
        root,
        "frontspan.config.json",
        "synthetic handwritten config\n",
      );
      expect(await applyCreation(request, digest)).toMatchObject({ ok: false });
      expect(await readFile(join(root, "frontspan.config.json"), "utf8")).toBe(
        "synthetic handwritten config\n",
      );
      expect(await readFile(join(root, "package.json"), "utf8")).toBe(
        "synthetic handwritten manifest\n",
      );
    });

    it("rejects a replaced directory and refuses a symlinked target", async () => {
      const parent = await sandbox();
      const outsider = await sandbox();
      const request = requestFor(join(parent, "synthetic-app"));
      const digest = await approve(request);
      await symlink(outsider, request.root);
      expect(await applyCreation(request, digest)).toMatchObject({ ok: false });
      await rename(request.root, join(parent, "synthetic-alias"));
      const empty = await sandbox();
      await rename(empty, request.root);
      expect(await applyCreation(request, digest)).toMatchObject({ ok: false });
      expect(await readdir(outsider)).toEqual([]);
      expect(await readdir(request.root)).toEqual([]);
    });

    it("reports partial work without removing successful files or a conflicting user file", async () => {
      const root = await sandbox();
      const request = requestFor(root);
      const digest = await approve(request);
      const realOpen =
        vi.mocked(open).getMockImplementation() ??
        (
          await vi.importActual<typeof import("node:fs/promises")>(
            "node:fs/promises",
          )
        ).open;
      vi.mocked(open).mockImplementation(async (path, flags, mode) => {
        if (path === join(root, "app/page.tsx"))
          await put(root, "app/page.tsx", "new handwritten page\n");
        return realOpen(path, flags, mode);
      });
      expect(await applyCreation(request, digest)).toEqual({
        ok: false,
        reason: "partial-creation",
        created: ["README.md"],
        incomplete: null,
        createdTarget: false,
      });
      expect(await readFile(join(root, "README.md"), "utf8")).toBe(
        "synthetic readme\n",
      );
      expect(await readFile(join(root, "app/page.tsx"), "utf8")).toBe(
        "new handwritten page\n",
      );
      expect(await readdir(root)).not.toContain("frontspan.config.json");
    });
  },
);
