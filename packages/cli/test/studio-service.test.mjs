import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createStudioReadService } from "../dist/studio-service.js";

const read = () => ({ signal: new globalThis.AbortController().signal });

test("reports missing evidence and never requests a candidate for Check", async () => {
  const baseline = vi.fn(async () => undefined);
  const candidate = vi.fn(() => {
    throw new Error("candidate must not be requested");
  });
  const service = createStudioReadService(
    { projectRoot: "unused" },
    async () => ({ evidence: [] }),
    { baseline, candidate },
  );
  expect(await service.check(read())).toEqual({
    ok: false,
    reason: "evidence-unavailable",
    diagnostics: [{ code: "EVIDENCE_UNAVAILABLE", severity: "error" }],
  });
  expect(baseline).toHaveBeenCalledOnce();
  expect(candidate).not.toHaveBeenCalled();
});

test("projects only wire-safe properties and preserves preset rechecks", async () => {
  const root = await mkdtemp(join(tmpdir(), "frontspan-studio-service-"));
  try {
    await writeFile(
      join(root, "frontspan.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        project: { name: "not-for-wire" },
      }),
    );
    const verifyInstall = vi.fn(async () => {});
    const service = createStudioReadService(
      { projectRoot: root },
      async () => ({ evidence: [], verifyInstall }),
    );
    expect(await service.project(read())).toEqual({
      ok: true,
      data: {
        configVersion: 1,
        profile: null,
        resources: [],
        endpoints: [],
        diagnostics: [],
      },
    });
    expect(verifyInstall).toHaveBeenCalledOnce();
    verifyInstall.mockRejectedValueOnce(new Error("do-not-disclose"));
    expect(await service.project(read())).toEqual({
      ok: false,
      reason: "evidence-unavailable",
      diagnostics: [{ code: "EVIDENCE_UNAVAILABLE", severity: "error" }],
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("an aborted preview never starts another evidence capture", async () => {
  const controller = new globalThis.AbortController();
  const candidate = vi.fn();
  const service = createStudioReadService({ projectRoot: "unused" }, vi.fn(), {
    baseline: async () => {
      controller.abort();
      return {};
    },
    candidate,
  });
  await expect(
    service.preview({ signal: controller.signal }),
  ).rejects.toHaveProperty("name", "AbortError");
  expect(candidate).not.toHaveBeenCalled();
});

test("distinguishes unavailable installed preset evidence from invalid configuration", async () => {
  const root = await mkdtemp(join(tmpdir(), "frontspan-studio-preset-"));
  try {
    const config = join(root, "frontspan.config.json");
    const pin = { package: "synthetic-preset", version: "1.0.0" };
    await writeFile(
      config,
      JSON.stringify({
        schemaVersion: 1,
        project: { name: "synthetic" },
        presets: [pin],
      }),
    );
    const service = createStudioReadService(
      { projectRoot: root },
      async () => ({
        evidence: [
          {
            ...pin,
            packageDirectory: "node_modules/synthetic-preset",
            expectedDigest: `sha256:${"0".repeat(64)}`,
          },
        ],
      }),
    );
    expect(await service.project(read())).toMatchObject({
      ok: false,
      reason: "evidence-unavailable",
    });
    await writeFile(config, "invalid config");
    expect(await service.project(read())).toMatchObject({
      ok: false,
      reason: "invalid-config",
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
