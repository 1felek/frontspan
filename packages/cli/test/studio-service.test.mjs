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

test.skipIf(typeof process.geteuid !== "function").each([
  ["check", "sync"],
  ["preview", "sync"],
  ["check", "promise"],
  ["preview", "promise"],
])(
  "captures %s evidence from a %s provider before its next microtask",
  async (method, delivery) => {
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
        settings.toolchain.parser = fixture.settings.toolchain.parser;
        settings.profile.mode = fixture.settings.profile.mode;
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
      function reuse() {
        locks.fill(0);
        snapshots.fill(0);
        map.clear();
        settings.toolchain.parser = "0.0.0";
        settings.profile.mode = "schemas";
      }
      function provide(side) {
        if (delivery === "promise") {
          return new Promise((resolve) => {
            globalThis.queueMicrotask(() => {
              resolve(capture(side));
              globalThis.queueMicrotask(reuse);
            });
          });
        }
        const supplied = capture(side);
        globalThis.queueMicrotask(reuse);
        return supplied;
      }
      const baseline = vi.fn(() => provide(fixture.baseline));
      const candidate = vi.fn(() => provide(fixture.candidate));
      const service = createStudioReadService(
        { projectRoot: root },
        async () => ({ evidence: [] }),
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

test.each(["lock", "snapshot", "snapshot set"])(
  "rejects an oversized %s without trusting a shadowed byte length",
  async (kind) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "frontspan-studio-evidence-limit-")),
    );
    try {
      await writeFile(
        join(root, "frontspan.config.json"),
        JSON.stringify({ schemaVersion: 1, project: { name: "synthetic" } }),
      );
      const fileLimit = 256 * 1024;
      const oversized = Buffer.alloc(
        fileLimit + (kind === "snapshot set" ? 0 : 1),
      );
      const shadow = vi.fn(() => 0);
      Object.defineProperty(oversized, "byteLength", { get: shadow });
      const snapshots = new Map();
      if (kind === "snapshot") snapshots.set("catalog", oversized);
      if (kind === "snapshot set") {
        for (let i = 0; i < 33; i++) snapshots.set(`resource-${i}`, oversized);
      }
      const mapSize = vi.fn(() => 0);
      const iterate = vi.fn(() => snapshots.entries());
      Object.defineProperties(snapshots, {
        size: { get: mapSize },
        [Symbol.iterator]: { value: iterate },
      });
      const inspectSettings = vi.fn(() => Object.prototype);
      const service = createStudioReadService(
        { projectRoot: root },
        async () => ({ evidence: [] }),
        {
          baseline: () => ({
            lockBytes: kind === "lock" ? oversized : Buffer.from("{}"),
            snapshots,
            settings: new Proxy(fixture.settings, {
              getPrototypeOf: inspectSettings,
            }),
          }),
          candidate: vi.fn(),
        },
      );
      expect(await service.check(read())).toEqual({
        ok: false,
        reason: "invalid-baseline",
        diagnostics: [{ code: "BASELINE_INVALID", severity: "error" }],
      });
      expect(shadow).not.toHaveBeenCalled();
      expect(mapSize).not.toHaveBeenCalled();
      expect(iterate).not.toHaveBeenCalled();
      expect(inspectSettings).not.toHaveBeenCalled();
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
