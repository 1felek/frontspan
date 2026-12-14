import { Buffer } from "node:buffer";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { expect, test, vi } from "vitest";
import fixture from "../../../scripts/fixtures/studio-parity/breaking.json" with { type: "json" };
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

test.skipIf(typeof process.geteuid !== "function").each(["check", "preview"])(
  "captures %s evidence before providers reuse their buffers and settings",
  async (method) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "frontspan-studio-evidence-")),
    );
    try {
      for (const [path, bytes] of Object.entries(fixture.files)) {
        const file = join(root, path);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, bytes, { mode: 0o640 });
      }
      const locks = Buffer.alloc(256 * 1024);
      const snapshots = Buffer.alloc(256 * 1024);
      const map = new Map();
      const settings = globalThis.structuredClone(fixture.settings);
      function capture(side) {
        const lockBytes = locks.subarray(
          0,
          locks.write(side.lock ?? fixture.files[side.lockPath]),
        );
        map.set(
          fixture.resourceId,
          snapshots.subarray(
            0,
            snapshots.write(fixture.files[side.snapshotPath]),
          ),
        );
        return { lockBytes, snapshots: map, settings };
      }
      const baseline = vi.fn(async () => capture(fixture.baseline));
      const candidate = vi.fn(async () => capture(fixture.candidate));
      const service = createStudioReadService(
        { projectRoot: root },
        async () => {
          locks.fill(0);
          snapshots.fill(0);
          map.clear();
          settings.toolchain.parser = "0.0.0";
          settings.profile.mode = "schemas";
          return { evidence: [] };
        },
        { baseline, candidate },
      );
      expect(await service[method](read())).toEqual({
        ok: true,
        data: method === "check" ? { status: "clean" } : fixture.expected,
      });
      expect(candidate).toHaveBeenCalledTimes(method === "check" ? 0 : 1);

      const oversized = {
        ...capture(fixture.baseline),
        lockBytes: Buffer.alloc(256 * 1024 + 1),
      };
      if (method === "check") {
        baseline.mockResolvedValueOnce(oversized);
        expect(await service.check(read())).toEqual({
          ok: false,
          reason: "invalid-baseline",
          diagnostics: [{ code: "BASELINE_INVALID", severity: "error" }],
        });
        expect(candidate).not.toHaveBeenCalled();
      } else {
        candidate.mockResolvedValueOnce(oversized);
        expect(await service.preview(read())).toEqual({
          ok: false,
          reason: "invalid-transition",
          diagnostics: [{ code: "TRANSITION_INVALID", severity: "error" }],
        });
        baseline.mockResolvedValueOnce(oversized);
        candidate.mockRejectedValueOnce(new Error("not for wire"));
        expect(await service.preview(read())).toEqual({
          ok: false,
          reason: "evidence-unavailable",
          diagnostics: [{ code: "EVIDENCE_UNAVAILABLE", severity: "error" }],
        });
      }
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  },
);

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
