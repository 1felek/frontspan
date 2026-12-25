import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { URL } from "node:url";
import { expect, test } from "vitest";
import {
  prepareTransaction,
  applyTransaction,
  previewTransactionRecovery,
} from "../src/config-transaction.mjs";
import { inspectRevision } from "../src/writer-api.js";
import { canonical } from "../src/generation-evidence.js";
import {
  applyFirstGeneration,
  applyFirstGenerationWithAbort,
  isVerifiedFirstGenerationAbort,
  observeFirstGenerationState,
  prepareFirstGeneration,
  previewFirstGeneration,
  previewFirstGenerationRecovery,
  recoverFirstGeneration,
} from "../src/first-generation-api.js";
import {
  applySyncPlan,
  previewSyncRecovery,
  applySyncRecovery,
} from "../src/sync-transaction-api.js";

const sha = (data) =>
  `sha256:${createHash("sha256").update(data).digest("hex")}`;
const options = { evidence: [] };
const rootConfig = "frontspan.config.json";
const baseline = "frontspan/frontspan.lock.json";
const store = ".cache/frontspan-transactions";
const mutex = `${store}/project.lock`;
const rawPath = "frontspan/contracts/widgets.swagger.json";
const json = (data) => canonical(data) + "\n";
const nextArtifacts = {
  "src/generated/index.ts":
    'export type * as widgets from "./widgets/index.js";\n',
  "src/generated/widgets/index.ts":
    'export type { Widget } from "./types.js";\n',
  "src/generated/widgets/types.ts": "export type Widget = { id: string };\n",
};
const files = [...Object.keys(nextArtifacts), baseline];
const absent = (path) =>
  expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });

// Synthetic, opaque capture data: this suite exercises Core, not the trusted
// import/snapshot-provenance and Codegen replay adapter.
async function fixture(run) {
  const root = await mkdtemp(join(tmpdir(), "frontspan-first-"));
  const at = (file) => join(root, file);
  const put = async (file, bytes) => {
    await mkdir(dirname(at(file)), { recursive: true });
    await writeFile(at(file), bytes);
  };
  const read = (file) => readFile(at(file), "utf8");
  try {
    const cfg = json({
      schemaVersion: 1,
      project: { name: "synthetic" },
      modules: { codegen: true },
    });
    await put(rootConfig, cfg);
    await put(
      "frontspan/resources/widgets.json",
      json({
        schemaVersion: 1,
        id: "widgets",
        kind: "http",
        contract: { kind: "file", path: rawPath },
        upstream: {
          baseUrl: {
            kind: "literal",
            value: "https://upstream.example.invalid",
          },
          auth: { kind: "none" },
        },
        direct: {
          allowed: true,
          publicBaseUrl: {
            kind: "literal",
            value: "https://public.example.invalid",
          },
        },
      }),
    );
    const source = { method: "GET", path: "/widgets/{id}" };
    const endpointId = "widgets.read";
    await put(
      "frontspan/endpoints/widgets/read.json",
      json({
        schemaVersion: 1,
        id: endpointId,
        resourceId: "widgets",
        source,
        domain: "widgets",
        name: "readWidget",
        execution: { mode: "direct" },
        response: { kind: "data" },
        query: { kind: "none" },
      }),
    );
    await mkdir(at("src/generated/widgets"), { recursive: true });
    const raw = "synthetic raw input",
      snapshot = "synthetic snapshot";
    const rawDigest = sha(raw),
      snapshotDigest = sha(snapshot);
    const snapshotPath = `frontspan/contracts/.snapshots/widgets/${snapshotDigest.slice(7)}.json`;
    await put(rawPath, raw);
    await put(snapshotPath, snapshot);
    const state = await inspectRevision(root, options);
    expect(state.ok).toBe(true);
    const grant = {
      authorityDigest: sha("synthetic authority"),
      baseConfigRevision: state.revision,
      endpointId,
      rawDigest,
      snapshotDigest,
    };
    const lock = {
      lockVersion: 1,
      irVersion: 1,
      configSchemaVersion: 1,
      toolchain: {
        emitter: "0.0.0",
        formatter: "3.10.1",
        frontspan: "0.0.0",
        parser: "1.18.1",
      },
      generationInputDigest: sha("inputs"),
      policyDigest: sha("policy"),
      resources: {
        widgets: {
          rawDigest,
          snapshotDigest,
          sourceDigest: sha("source"),
          sourceVersion: "2.0",
        },
      },
      endpoints: {
        [endpointId]: {
          sourceOperationId: JSON.stringify([
            "widgets",
            source.method,
            source.path,
          ]),
          exposedDigest: sha("exposed"),
        },
      },
      artifacts: Object.fromEntries(
        Object.entries(nextArtifacts).map(([file, bytes]) => [
          file,
          {
            kind: file.endsWith("/types.ts") ? "types" : "barrel",
            owners: file.endsWith("/types.ts")
              ? [["endpoint", endpointId]]
              : [["domain", "widgets"]],
            digest: sha(bytes),
          },
        ]),
      ),
    };
    const evidence = {
      configDigest: sha("config"),
      nextLockText: json(lock),
      nextArtifacts,
    };
    const verify = () => grant;
    const capture = () => evidence;
    const preview = () =>
      previewFirstGeneration(root, options, verify, capture);
    const prepare = async (authority = verify, recapture = capture) => {
      const prior = await preview();
      expect(prior.ok).toBe(true);
      return prepareFirstGeneration(
        root,
        options,
        prior.planDigest,
        authority,
        recapture,
      );
    };
    await run({
      root,
      at,
      put,
      read,
      cfg,
      grant,
      snapshotPath,
      evidence,
      verify,
      capture,
      preview,
      prepare,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// Keep each case to as few transactions as its guarantee needs: every durable
// write is slow on a loaded runner, and the per-test limit is deliberate.
test("previews read-only, then prepares the approved attempt without writing", () =>
  fixture(async ({ at, grant, evidence, prepare, preview, snapshotPath }) => {
    const prior = await preview();
    expect(prior).toEqual({
      ok: true,
      planDigest: expect.stringMatching(/^sha256:/u),
    });
    const phases = [];
    const prepared = await prepare(
      (request) => {
        phases.push(request.phase);
        expect(request.approvedPlanDigest).toBe(prior.planDigest);
        return grant;
      },
      (_grant, input) => {
        expect(input).toMatchObject({
          rawPath,
          snapshotPath,
          generatedRoot: "src/generated",
        });
        return evidence;
      },
    );
    expect(prepared).toMatchObject({
      ok: true,
      receipt: { kind: "first-generation", version: 1 },
    });
    expect(phases).toEqual(["prepare"]);
    await absent(at(".cache"));
  }));

test("recaptures the original attempt under the mutex", () =>
  fixture(
    async ({ root, at, read, grant, evidence, preview, snapshotPath }) => {
      const prior = await preview();
      expect(prior.ok).toBe(true);
      const phases = [];
      const { receipt } = await prepareFirstGeneration(
        root,
        options,
        prior.planDigest,
        async (request) => {
          phases.push(request.phase);
          expect(request.approvedPlanDigest).toBe(prior.planDigest);
          if (request.phase === "apply") {
            expect(JSON.parse(await read(mutex))).toMatchObject({
              kind: "first-generation",
              version: 1,
              planDigest: prior.planDigest,
            });
            for (const file of files) await absent(at(file));
          }
          return grant;
        },
        (_grant, input) => {
          expect(input).toMatchObject({
            rawPath,
            snapshotPath,
            generatedRoot: "src/generated",
          });
          return evidence;
        },
      );
      await absent(at(".cache"));
      expect(await applyFirstGeneration(root, receipt)).toEqual({
        ok: true,
        status: "applied",
      });
      expect(phases).toEqual(["prepare", "apply"]);
      for (const [file, bytes] of Object.entries({
        ...nextArtifacts,
        [baseline]: evidence.nextLockText,
      })) {
        expect(await read(file)).toBe(bytes);
      }
      await absent(at(mutex));
    },
  ));

test("only the original receipt applies, and only once", () =>
  fixture(async ({ root, at, grant, prepare, preview }) => {
    const phases = [];
    const { receipt } = await prepare(({ phase }) => {
      phases.push(phase);
      return grant;
    });
    expect(await applyFirstGeneration(root, { ...receipt })).toMatchObject({
      ok: false,
    });
    expect(await applySyncPlan(root, receipt)).toMatchObject({
      ok: false,
      code: "TX_INVALID",
    });
    expect(await applyFirstGeneration(root, receipt)).toEqual({
      ok: true,
      status: "applied",
    });
    // Refused receipts must never reach the verifier, which claims the attempt.
    expect(phases).toEqual(["prepare", "apply"]);
    await absent(at(mutex));
    expect(await applyFirstGeneration(root, receipt)).toMatchObject({
      ok: false,
    });
    expect(await preview()).toMatchObject({ ok: false });
  }));

test.each([
  "exact",
  "unknown",
  "alias",
  "symlink",
  "old-lock",
  "wrong-grant",
  "extra-artifact",
  "wrong-profile",
])("rejects %s without writing", (kind) =>
  fixture(async ({ root, at, put, preview, grant, evidence }) => {
    const occupied = {
      exact: [files[0], nextArtifacts[files[0]]],
      unknown: ["src/generated/extra/nested.ts", "manual"],
      alias: ["src/generated/INDEX.ts", "manual"],
      "old-lock": [baseline, evidence.nextLockText],
    }[kind];
    if (occupied) await put(...occupied);
    if (kind === "symlink")
      await symlink(at("frontspan"), at("src/generated/other"));
    const altered = globalThis.structuredClone(evidence);
    if (kind === "extra-artifact")
      altered.nextArtifacts["src/generated/widgets/service.ts"] =
        "export {};\n";
    if (kind === "wrong-profile") {
      const lock = JSON.parse(altered.nextLockText);
      lock.artifacts[files[2]].kind = "service";
      altered.nextLockText = json(lock);
    }
    const result = ["wrong-grant", "extra-artifact", "wrong-profile"].includes(
      kind,
    )
      ? await previewFirstGeneration(
          root,
          options,
          () => (kind === "wrong-grant" ? null : grant),
          () => altered,
        )
      : await preview();
    expect(result).toMatchObject({ ok: false });
    expect(result).not.toHaveProperty("planDigest");
    await absent(at(".cache"));
    if (occupied)
      expect(await readFile(at(occupied[0]), "utf8")).toBe(occupied[1]);
  }),
);

test.each(["snapshot", "raw", "authored", "parent", "output", "grant"])(
  "refuses locked %s drift before staging",
  (kind) =>
    fixture(async ({ root, at, put, cfg, grant, prepare, snapshotPath }) => {
      const { receipt } = await prepare(async ({ phase }) => {
        if (phase !== "apply") return grant;
        if (kind === "snapshot") await unlink(at(snapshotPath));
        if (kind === "raw") await put(rawPath, "changed");
        if (kind === "authored") await put(rootConfig, cfg + "\n");
        if (kind === "parent") {
          await rename(at("src/generated/widgets"), at("src/previous"));
          await mkdir(at("src/generated/widgets"));
        }
        if (kind === "output") await put(files[0], nextArtifacts[files[0]]);
        return kind === "grant"
          ? { ...grant, authorityDigest: sha("different") }
          : grant;
      });
      expect(await applyFirstGeneration(root, receipt)).toMatchObject({
        ok: false,
        code: "TX_REVALIDATE",
      });
      await absent(at(mutex));
      await absent(at(`${store}/${receipt.id}.first-generation`));
      for (const file of files)
        if (kind !== "output" || file !== files[0]) await absent(at(file));
    }),
);

test("an authenticated pre-staging release signals a receipt-bound safe abort", () =>
  fixture(async ({ root, at, grant, prepare }) => {
    const { receipt } = await prepare(({ phase }) =>
      phase === "apply" ? null : grant,
    );
    const aborted = await applyFirstGenerationWithAbort(root, receipt);
    expect(aborted).toEqual({ ok: false, code: "TX_REVALIDATE" });
    expect(isVerifiedFirstGenerationAbort(aborted, receipt)).toBe(true);
    expect(isVerifiedFirstGenerationAbort({ ...aborted }, receipt)).toBe(false);
    expect(isVerifiedFirstGenerationAbort(aborted, { ...receipt })).toBe(false);
    for (const file of [...files, mutex]) await absent(at(file));

    const retry = await prepare();
    expect(await applyFirstGenerationWithAbort(root, retry.receipt)).toEqual({
      ok: true,
      status: "applied",
    });
  }));

test("an unauthenticated release never signals a safe abort", () =>
  fixture(async ({ root, at, grant, prepare }) => {
    const uncertain = await prepare(async ({ phase }) => {
      if (phase !== "apply") return grant;
      await unlink(at(mutex));
      return null;
    });
    const failed = await applyFirstGenerationWithAbort(root, uncertain.receipt);
    expect(failed.ok).toBe(false);
    expect(isVerifiedFirstGenerationAbort(failed, uncertain.receipt)).toBe(
      false,
    );
    await absent(at(mutex));

    const retry = await prepare();
    expect(await applyFirstGenerationWithAbort(root, retry.receipt)).toEqual({
      ok: true,
      status: "applied",
    });
  }));

test("a fresh valid but different recapture never replaces the approved digest", () =>
  fixture(async ({ root, at, evidence, prepare }) => {
    let captures = 0;
    const { receipt } = await prepare(undefined, () =>
      ++captures === 1
        ? evidence
        : { ...evidence, configDigest: sha("other settings") },
    );
    expect(await applyFirstGeneration(root, receipt)).toEqual({
      ok: false,
      code: "TX_REVALIDATE",
    });
    expect(captures).toBe(2);
    for (const file of [...files, mutex]) await absent(at(file));
  }));

test("unrecognized private store evidence takes precedence over preview", () =>
  fixture(async ({ at, put, preview }) => {
    await mkdir(at(store), { recursive: true, mode: 0o700 });
    await put(`${store}/.gitignore`, "*\n");
    await put(`${store}/leftover.recover`, "manual");
    expect(await preview()).toEqual({ ok: false, code: "TX_MANUAL" });
    await absent(at(mutex));
  }));

// Runs `during` while a config or first-generation writer holds the mutex.
async function whileHeld({ root, cfg, grant, prepare }, firstOwns, during) {
  const changes = [{ file: rootConfig, before: cfg, after: cfg + "\n" }];
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const checkpoint = async () => {
    entered.resolve();
    await release.promise;
    return true;
  };
  const { receipt } = await prepare(async ({ phase }) => {
    if (firstOwns && phase === "apply") await checkpoint();
    return grant;
  });
  const config = await prepareTransaction(root, changes);
  const pending = firstOwns
    ? applyFirstGeneration(root, receipt)
    : applyTransaction(root, config, changes, checkpoint);
  try {
    await Promise.race([
      entered.promise,
      pending.then(() => {
        throw new Error("writer returned before checkpoint");
      }),
    ]);
    await during({ receipt, config, changes });
  } finally {
    release.resolve();
    await pending;
  }
}

test.each([false, true])(
  "shares the config mutex (first-generation owns it: %s)",
  (firstOwns) =>
    fixture(async (context) => {
      const { root, at, cfg, preview } = context;
      await whileHeld(context, firstOwns, async ({ config, changes }) => {
        expect(await observeFirstGenerationState(root)).toEqual({
          ok: false,
          code: "TX_BUSY",
        });
        expect(await preview()).toEqual({ ok: false, code: "TX_BUSY" });
        if (firstOwns)
          await expect(
            applyTransaction(root, config, changes, () => true),
          ).rejects.toMatchObject({ code: "TX_BUSY" });
      });
      if (!firstOwns)
        expect(await readFile(at(rootConfig), "utf8")).toBe(cfg + "\n");
    }),
);

test("a refused attempt leaves the config writer's lock untouched", () =>
  fixture(async (context) => {
    const { root, at, cfg } = context;
    await whileHeld(context, false, async ({ receipt }) => {
      const lockPath = at(mutex);
      const before = await lstat(lockPath, { bigint: true });
      const bytes = await readFile(lockPath);
      const refused = await applyFirstGenerationWithAbort(root, receipt);
      expect(refused).toEqual({ ok: false, code: "TX_BUSY" });
      expect(isVerifiedFirstGenerationAbort(refused, receipt)).toBe(true);
      expect(await readFile(lockPath)).toEqual(bytes);
      expect(await lstat(lockPath, { bigint: true })).toMatchObject({
        ino: before.ino,
        ctimeNs: before.ctimeNs,
      });
      for (const file of files) await absent(at(file));
    });
    expect(await readFile(at(rootConfig), "utf8")).toBe(cfg + "\n");
  }));

test("a fresh attempt succeeds after the config writer that refused it finishes", () =>
  fixture(async (context) => {
    const { root, put, cfg, prepare } = context;
    await whileHeld(context, false, async ({ receipt }) => {
      expect(await applyFirstGenerationWithAbort(root, receipt)).toEqual({
        ok: false,
        code: "TX_BUSY",
      });
    });
    await put(rootConfig, cfg);
    const retry = await prepare();
    expect(await applyFirstGenerationWithAbort(root, retry.receipt)).toEqual({
      ok: true,
      status: "applied",
    });
  }));

const journal = new URL("../src/sync-journal.mjs", import.meta.url).href;
const childSource = `
  import fs from "node:fs/promises";
  import { syncBuiltinESMExports } from "node:module";
  process.once("message", async ({ root, entries, cut }) => {
    let receipt;
    const stop = () => {
      process.on("message", () => {});
      process.send(receipt);
      return new Promise(() => {});
    };
    const rmdir = fs.rmdir, link = fs.link;
    fs.rmdir = async (path) => {
      if (cut === "cleanup" && path.endsWith(".first-generation")) await stop();
      return rmdir(path);
    };
    fs.link = async (from, to) => {
      if (cut === "no-clobber" && to.endsWith("/generated/index.ts")) {
        await fs.writeFile(to, "manual bytes", { flag: "wx" });
      }
      return link(from, to);
    };
    syncBuiltinESMExports();
    const api = await import(${JSON.stringify(journal)});
    const project = await api.observeFirstGenerationWriter(root);
    const paths = entries.map((entry) => entry.file);
    const parents = await api.observeFirstGenerationTargets(root, project.projectBinding, "src/generated", paths, 0);
    receipt = await api.prepareFirstGenerationTransaction(root, entries,
      cut === "discard" ? stop : () => true,
      cut === "all" ? stop : () => true,
      cut === "prefix" ? stop : () => true,
      { ...project, planDigest: "sha256:" + "a".repeat(64), parents });
    try {
      await api.applyFirstGenerationTransaction(root, receipt);
    } catch (error) {
      process.send({ receipt, code: error.code });
    }
  });`;

async function intercept({ root, evidence }, cut) {
  const child = spawn(
    process.execPath,
    ["--input-type=module", "--eval", childSource],
    {
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    },
  );
  const exit = once(child, "exit");
  const message = once(child, "message", {
    signal: globalThis.AbortSignal.timeout(5000),
  });
  try {
    child.send({
      root,
      cut,
      entries: files.map((file) => ({
        file,
        beforeDigest: null,
        after: file === baseline ? evidence.nextLockText : nextArtifacts[file],
      })),
    });
    return (await message)[0];
  } finally {
    child.kill("SIGKILL");
    await exit;
  }
}

test.each([
  ["discard", "discard"],
  ["prefix", "rollback"],
  ["all", "rollback"],
  ["cleanup", "cleanup"],
])("recovers the authenticated %s cut as %s", (cut, action) =>
  fixture(async (fixture) => {
    const { root, at, read, evidence, preview } = fixture;
    const receipt = await intercept(fixture, cut);
    expect(await preview()).toEqual({ ok: false, code: "TX_BUSY" });
    if (cut === "all" || cut === "cleanup")
      expect(await read(baseline)).toBe(evidence.nextLockText);
    if (cut === "prefix" || cut === "discard") await absent(at(baseline));
    expect(await previewSyncRecovery(root, receipt)).toEqual({
      ok: false,
      code: "TX_INVALID",
    });
    await expect(
      previewTransactionRecovery(root, receipt),
    ).rejects.toMatchObject({ code: "TX_INVALID" });
    expect(
      await previewFirstGenerationRecovery(root, {
        ...receipt,
        proof: randomUUID(),
      }),
    ).toMatchObject({ ok: false });
    const state = await previewFirstGenerationRecovery(root, receipt);
    expect(state).toMatchObject({ ok: true, action });
    expect(await applySyncRecovery(root, receipt, state.stateDigest)).toEqual({
      ok: false,
      code: "TX_INVALID",
    });
    expect(
      await recoverFirstGeneration(root, receipt, sha("stale")),
    ).toMatchObject({ ok: false, code: "TX_CONFLICT" });
    const identities =
      action === "cleanup"
        ? await Promise.all(
            files.map((file) => lstat(at(file), { bigint: true })),
          )
        : [];
    expect(
      await recoverFirstGeneration(root, receipt, state.stateDigest),
    ).toEqual({ ok: true, action });
    await absent(at(mutex));
    for (const [i, file] of files.entries()) {
      if (action === "cleanup")
        expect((await lstat(at(file), { bigint: true })).ino).toBe(
          identities[i].ino,
        );
      else await absent(at(file));
    }
    expect(
      await recoverFirstGeneration(root, receipt, state.stateDigest),
    ).toMatchObject({ ok: false });
  }),
);

test.each(["prefix", "cleanup"])(
  "refuses byte-identical replacement at %s",
  (cut) =>
    fixture(async (fixture) => {
      const { root, at, read, put } = fixture;
      const receipt = await intercept(fixture, cut);
      const state = await previewFirstGenerationRecovery(root, receipt);
      expect(state).toMatchObject({
        ok: true,
        action: cut === "prefix" ? "rollback" : "cleanup",
      });
      await rename(at(files[0]), at("original.ts"));
      await put(files[0], nextArtifacts[files[0]]);
      expect(
        await recoverFirstGeneration(root, receipt, state.stateDigest),
      ).toMatchObject({ ok: false, code: "TX_CONFLICT" });
      expect(await read(files[0])).toBe(nextArtifacts[files[0]]);
      expect(await read(files[1])).toBe(nextArtifacts[files[1]]);
      expect(JSON.parse((await read(mutex)).split("\n")[0]).id).toBe(
        receipt.id,
      );
    }),
);

test("exclusive link never overwrites a late arrival between check and creation", () =>
  fixture(async (fixture) => {
    const { root, at, read } = fixture;
    const { receipt, code } = await intercept(fixture, "no-clobber");
    expect(code).toBe("TX_CONFLICT");
    expect(await read(files[0])).toBe("manual bytes");
    for (const file of files.slice(1)) await absent(at(file));
    expect(await previewFirstGenerationRecovery(root, receipt)).toMatchObject({
      ok: false,
      code: "TX_CONFLICT",
    });
  }));
