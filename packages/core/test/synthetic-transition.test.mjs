import { execFileSync, fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  appendFile,
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";
import { fixture } from "./runtime-fixture.mjs";
import { canonical, hash } from "../src/generation-evidence.js";
import * as config from "../src/config-transaction.mjs";
import * as sync from "../src/sync-journal.mjs";

const require = createRequire(import.meta.url);
const core = fileURLToPath(new URL("../", import.meta.url));
const child = fileURLToPath(new URL("./synthetic-child.mjs", import.meta.url));
let temp, modulePath, tx;
beforeAll(async () => {
  // Link private primitives only into this disposable build. No shipped export,
  // test fault switch, or replacement of the real legacy writer functions.
  temp = await mkdtemp(join(tmpdir(), "frontspan-c2-test-"));
  execFileSync(
    process.execPath,
    [
      require.resolve("typescript/bin/tsc"),
      "-p",
      "tsconfig.typecheck.json",
      "--noEmit",
      "false",
      "--declaration",
      "false",
      "--outDir",
      temp,
    ],
    { cwd: core, stdio: "inherit" },
  );
  await appendFile(
    join(temp, "src/sync-journal.mjs"),
    "\nexport {auth,baseline,changed,checkGeneratedTree,checkSpelling,checkedPrivate,workspace,commitment,decisionStage,encode,identity,journal,mutate,parent,recordPhase,release,requireRootMount,scan,seal,stage,stamp,target,unchangedLock,work};\n",
  );
  for (const name of [
    "synthetic-transition.mjs",
    "synthetic-journal.mjs",
    "synthetic-custody.mjs",
  ])
    await copyFile(
      join(core, "preflight", name),
      join(temp, "preflight", name),
    );
  modulePath = join(temp, "preflight/synthetic-transition.mjs");
  tx = require(modulePath);
}, 15000);
afterAll(async () => {
  if (temp) await rm(temp, { recursive: true, force: true });
});

const index = "src/generated/index.ts";
const widgets = "src/generated/widgets";
const types = widgets + "/types.ts";
const barrel = widgets + "/index.ts";
const schemas = widgets + "/schemas.ts";
const service = widgets + "/service.ts";
const lock = "frontspan/frontspan.lock.json";
const store = ".cache/frontspan-transactions";
const mutex = store + "/project.lock";
const absent = (path) =>
  expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
const contents = (path) => readFile(path, "utf8");
const stat = (path) => lstat(path, { bigint: true });
const busy = (result) =>
  expect(result).rejects.toMatchObject({ code: "TX_BUSY" });
const refused = (result) =>
  expect(result).rejects.toMatchObject({
    code: expect.stringMatching(/^TX_/u),
  });
const json = (value) => canonical(value) + "\n";

// Include the checkout, external custody, every staged image and all guards.
// Exclude atime only: the observation itself can update it.
async function evidence(root) {
  async function visit(path) {
    const s = await stat(path);
    const pin = [
      s.dev,
      s.ino,
      s.birthtimeNs,
      s.ctimeNs,
      s.mtimeNs,
      s.mode,
      s.uid,
      s.gid,
      s.nlink,
      s.size,
    ];
    if (s.isDirectory()) {
      const entries = [];
      for (const name of (await readdir(path)).sort())
        entries.push([name, await visit(join(path, name))]);
      return [pin, entries];
    }
    return [
      pin,
      s.isSymbolicLink()
        ? await readlink(path)
        : (await readFile(path)).toString("base64"),
    ];
  }
  return visit(dirname(root));
}
async function unchangedEvidence(root, attempt) {
  const before = await evidence(root);
  await attempt();
  expect(await evidence(root)).toEqual(before);
}

async function paused(f, cut, p, run) {
  const worker = fork(
    child,
    [JSON.stringify({ modulePath, root: f.root, cut, preview: p })],
    { execArgv: [] },
  );
  const exit = once(worker, "exit");
  try {
    expect((await Promise.race([once(worker, "message"), exit]))[0]).toBe(cut);
    await run();
    worker.send("resume");
    expect(await exit).toEqual([cut === "delayed" ? 73 : 0, null]);
  } finally {
    if (worker.exitCode === null) worker.kill();
  }
}

async function setup(ctx) {
  const f = await fixture(ctx);
  const { at, root, files, output, candidate, put } = f;
  const { reservation, binding } = await config.context(root);
  const external = (name) => join(reservation, name);
  const receipt = async () => JSON.parse(await contents(external("receipt")));
  // Make both barrels change, so all five changed prefixes can be observed.
  output[index] = "runtime root\n";
  candidate.artifacts[index].digest = hash(output[index]);
  await put("frontspan.config.json", "{}\n");
  const side = (mode, pins, bytes) => ({
    mode,
    lockDigest: hash(json(pins)),
    artifacts: pins.artifacts,
    capture: {
      revision: hash(mode),
      files: Object.fromEntries(
        Object.entries({ "frontspan.config.json": "{}\n", ...bytes }).map(
          ([path, value]) => [
            path,
            { size: value.length, digest: hash(value) },
          ],
        ),
      ),
    },
    packages: {
      carrierEntryDigest: hash(mode),
      entries: {
        "node_modules/synthetic": {
          version: "0.0.0",
          installedTreeDigest: hash(mode),
        },
      },
    },
    policyDigest: pins.policyDigest,
    toolchain: pins.toolchain,
    generationInputDigest: pins.generationInputDigest,
    endpointId: "widgets.read",
    resourceId: "widgets",
    generatedRoot: "src/generated",
  });
  const subject = {
    baselineLock: files[lock],
    candidateLock: json(candidate),
    output,
    evidence: {
      baseline: side("types", f.baseline, files),
      candidate: side("validated-services", candidate, {
        ...output,
        [lock]: json(candidate),
      }),
      admissionDigest: hash("generation"),
      classification: "review-required",
      changes: [{ kind: "execution" }],
      impactedEndpoints: ["widgets.read"],
      impactedArtifacts: Object.keys(output).sort(),
      artifacts: Object.keys(output)
        .sort()
        .map((path) => ({
          path,
          old: f.baseline.artifacts[path] ?? null,
          next: candidate.artifacts[path],
        })),
    },
  };
  let approved = null;
  const capture = ({ projectBinding }) => {
    expect(projectBinding).toBe(binding);
    return { subject: canonical(subject), accepted: true, approval: approved };
  };
  approved = await tx.preview(root, capture);
  const apply = (fn = capture) => tx.apply(root, fn, approved, true);
  const preview = () => tx.previewRecovery(root);
  const recover = (p) => tx.recover(root, p, true);
  const crash = (cut, preview) => {
    const result = spawnSync(
      process.execPath,
      [
        child,
        JSON.stringify({
          modulePath,
          root,
          cut,
          approved,
          subject: canonical(subject),
          preview,
        }),
      ],
      { encoding: "utf8", timeout: 5000 },
    );
    expect(result.status, `${cut}: ${result.stderr}`).toBe(73);
  };
  const verify = async (prefix) => {
    for (const [i, path] of [index, barrel, schemas, service, lock].entries()) {
      const expected =
        i < prefix
          ? path === lock
            ? subject.candidateLock
            : output[path]
          : files[path];
      if (expected === undefined) await absent(at(path));
      else expect(await contents(at(path))).toBe(expected);
    }
    expect(await contents(at(types))).toBe(files[types]);
    expect(await contents(at("frontspan.config.json"))).toBe("{}\n");
  };
  const clean = async () => {
    await absent(reservation);
    expect(await readdir(at(store))).toEqual([".gitignore"]);
  };
  return {
    ...f,
    external,
    receipt,
    reservation,
    subject,
    approved,
    capture,
    apply,
    preview,
    recover,
    crash,
    verify,
    clean,
  };
}

test("consent, independent exact acceptance, durable receipt, one claim and lock last", async (ctx) => {
  const {
    root,
    at,
    capture,
    approved,
    apply,
    verify,
    clean,
    reservation,
    external,
    receipt,
    preview,
  } = await setup(ctx);
  await unchangedEvidence(root, async () => {
    await refused(tx.apply(root, capture, approved, false));
    await refused(tx.apply(root, capture, hash("wrong"), true));
    await refused(apply((req) => ({ ...capture(req), accepted: false })));
  });
  await absent(reservation);
  await absent(at(".cache"));
  const unchanged = await stat(at(types));
  const phases = [];
  expect(
    await apply(async (req) => {
      phases.push(req.phase);
      if (req.phase === "locked") {
        await verify(0);
        expect(await receipt()).toMatchObject({
          version: 1,
          kind: "runtime-transition",
          projectBinding: req.projectBinding,
          planDigest: approved,
        });
        expect((await stat(reservation)).mode & 0o777n).toBe(0o700n);
        for (const name of ["receipt", "claim"])
          expect((await stat(external(name))).mode & 0o777n).toBe(0o600n);
        await unchangedEvidence(root, async () => {
          await busy(preview());
          await busy(apply());
        });
      }
      if (req.phase === "before-lock") await verify(4);
      return capture(req);
    }),
  ).toEqual({ status: "applied" });
  expect(phases).toEqual(["prepare", "locked", "before-lock"]);
  await verify(5);
  await clean();
  expect((await stat(at(types))).ino).toBe(unchanged.ino);
  await unchangedEvidence(root, () => refused(apply()));
});

test.for([
  "baseline.capture",
  "candidate.capture",
  "baseline.packages",
  "candidate.packages",
  "admissionDigest",
  "changes",
  "approval",
  "accepted",
])("locked %s drift: verified pre-stage abort only", async (key, ctx) => {
  const { apply, capture, subject, verify, clean } = await setup(ctx);
  await expect(
    apply((req) => {
      if (req.phase !== "locked") return capture(req);
      if (key === "approval" || key === "accepted")
        return { ...capture(req), [key]: false };
      const [side, field] = key.split(".");
      const data = subject.evidence;
      if (field === "capture")
        data[side].capture.files["frontspan.config.json"].digest =
          hash("drift");
      else if (field === "packages")
        data[side].packages.entries[
          "node_modules/synthetic"
        ].installedTreeDigest = hash("drift");
      else if (key === "changes") data.changes[0].kind = "other";
      else data[key] = hash("drift");
      return capture(req);
    }),
  ).rejects.toMatchObject({ code: "TX_REVALIDATE" });
  await verify(0);
  await clean();
});

test.for([
  ["sync:claim", 0, "discard"],
  ["locked", 0, "discard"],
  ["ready", 0, "discard"],
  ["renamed:0.next", 1, "rollback"],
  ["renamed:1.next", 2, "rollback"],
  ["removed:2.next", 3, "rollback"],
  ["removed:3.next", 4, "rollback"],
  ["before-lock", 4, "rollback"],
  ["renamed:5.next", 5, "rollback"],
  ["published", 5, "cleanup"],
  ["removed:0.undo", 5, "cleanup"],
  ["cleaned", 5, "cleanup"],
])(
  "interrupted apply %s: authenticate prefix, never infer commit from bytes",
  async ([cut, prefix, action], ctx) => {
    const { crash, preview, recover, verify, clean, root, at } =
      await setup(ctx);
    const unchanged = await stat(at(types));
    crash(cut);
    await verify(prefix);
    const p = await preview();
    expect(p.action).toBe(action);
    expect(await preview()).toEqual(p);
    await unchangedEvidence(root, async () => {
      await refused(tx.recover(root, p, false));
      await refused(recover({ ...p, stateDigest: hash("stale") }));
      await refused(recover({ ...p, action: "other" }));
    });
    expect(await recover(p)).toEqual({ action });
    await verify(action === "cleanup" ? 5 : 0);
    expect((await stat(at(types))).ino).toBe(unchanged.ino);
    await clean();
    await unchangedEvidence(root, () => refused(recover(p)));
  },
);

test.for([
  "sync:receipt",
  "journal",
  "ticket",
  "workspace",
  "sync:0.next",
  "sync:0.undo",
  "sync:1.next",
  "sync:1.undo",
  "sync:2.next",
  "sync:3.next",
  "sync:5.next",
  "sync:5.undo",
  "linked:2.next",
  "linked:3.next",
  "decision-stage",
  "sync:decision",
  "removed:project.lock",
  "removed:decision",
  "removed:ticket",
  "removed:claim",
  "removed:receipt",
])("uncertain apply cut %s preserves evidence", async (cut, ctx) => {
  const { crash, preview, recover, root, apply, at, verify, reservation } =
    await setup(ctx);
  crash(cut);
  if (cut === "removed:ticket") {
    await verify(5);
    expect(await readdir(at(store))).toEqual([".gitignore"]);
    expect((await readdir(reservation)).sort()).toEqual(["claim", "receipt"]);
  }
  await unchangedEvidence(root, async () => {
    await refused(preview());
    await refused(recover({ action: "cleanup", stateDigest: hash("stale") }));
    await refused(apply());
  });
  if (cut === "sync:receipt") await absent(at(".cache"));
});

test.for([
  ["ready", "admitted"],
  ["ready", "guard"],
  ["ready", "sync:recovery"],
  ["ready", "guard-drift"],
  ["removed:5.undo", "guard-marker"],
  ["removed:5.undo", "guard-workspace"],
  ["ready", "removed:0.next"],
  ["ready", "cleaned"],
  ["renamed:5.next", "renamed:5.undo"],
  ["renamed:5.next", "removed:service.ts"],
  ["renamed:5.next", "removed:schemas.ts"],
  ["renamed:5.next", "renamed:1.undo"],
  ["renamed:5.next", "renamed:0.undo"],
  ["renamed:5.next", "published"],
  ["published", "removed:0.undo"],
  ["published", "cleanup-drift"],
  ["published", "cleanup-target"],
  ["published", "cleanup-marker"],
  ["published", "cleanup-journal"],
  ["published", "cleanup-stage"],
  ["published", "release-drift"],
  ["published", "cleaned"],
  ["published", "removed:project.lock"],
])("interrupted recovery %s / %s never resumes", async ([cut, second], ctx) => {
  const { crash, preview, recover, at, receipt, reservation, root, apply } =
    await setup(ctx);
  crash(cut);
  const p = await preview();
  const original = await receipt();
  const workspace = at(`${store}/${original.id}.runtime-transition`);
  const undo =
    second === "cleanup-drift"
      ? await Promise.all(
          ["1.undo", "5.undo"].map(async (name) => [
            name,
            await stat(join(workspace, name)),
            await readFile(join(workspace, name)),
          ]),
        )
      : [];
  crash(second, p);
  if (second === "admitted")
    expect(
      (await readdir(reservation)).filter((name) => name.endsWith(".recover")),
    ).toHaveLength(1);
  else
    expect(
      (await stat(at(`${store}/${original.id}.recover`))).isDirectory(),
    ).toBe(true);
  await unchangedEvidence(root, async () => {
    await busy(preview());
    await busy(recover(p));
    await busy(apply());
  });
  expect(await receipt()).toEqual(original);
  if (second === "guard-marker" || second === "guard-workspace") {
    expect(await readdir(at(store))).toContain("project.lock");
    if (second === "guard-marker") expect(await readdir(workspace)).toEqual([]);
    else await absent(workspace);
  }
  if (second.startsWith("cleanup-")) {
    expect(await readdir(at(store))).toContain("project.lock");
    expect((await readdir(workspace)).sort()).toEqual(["1.undo", "5.undo"]);
    for (const [name, prior, bytes] of undo) {
      const path = join(workspace, name);
      expect((await stat(path)).ino).toBe(prior.ino);
      expect(await readFile(path)).toEqual(bytes);
    }
  }
  if (second === "release-drift")
    expect(await readdir(reservation)).toEqual(
      expect.arrayContaining(["claim", "receipt", "recovery"]),
    );
  if (second === "guard-drift")
    expect(await contents(at(types))).toBe("foreign\n");
});

test.for([
  "released-guard",
  "removed:decision",
  "removed:admission",
  "removed:claim",
  "removed:recovery",
  "removed:receipt",
])("interrupted final recovery release %s is manual", async (cut, ctx) => {
  const f = await setup(ctx);
  f.crash("published");
  const p = await f.preview();
  const guard = f.at(`${store}/${(await f.receipt()).id}.recover`);
  f.crash(cut, p);
  const members = await readdir(f.reservation);
  if (cut === "removed:recovery")
    expect(members.sort()).toEqual(["claim", "receipt"]);
  if (cut === "removed:claim") expect(members).toEqual(["receipt"]);
  if (cut === "removed:receipt" || cut === "released-guard")
    expect(members).toEqual([]);
  const denial = cut === "released-guard" ? refused : busy;
  if (cut !== "released-guard")
    expect((await stat(guard)).isDirectory()).toBe(true);
  await unchangedEvidence(f.root, async () => {
    await denial(f.preview());
    await denial(f.recover(p));
    await busy(f.apply());
  });
  await f.verify(5);
});

test("a changed live authored capture aborts before staging and preserves the edit", async (ctx) => {
  const f = await setup(ctx);
  await refused(
    f.apply(async (req) => {
      if (req.phase === "locked") await f.put("frontspan.config.json", "{ }\n");
      const bytes = await contents(f.at("frontspan.config.json"));
      f.subject.evidence.candidate.capture.files["frontspan.config.json"] = {
        size: bytes.length,
        digest: hash(bytes),
      };
      return f.capture(req);
    }),
  );
  expect(await contents(f.at("frontspan.config.json"))).toBe("{ }\n");
  expect(await contents(f.at(lock))).toBe(f.files[lock]);
  await f.clean();
});

async function replace(path) {
  const next = path + ".replacement";
  await copyFile(path, next);
  await rename(next, path);
}

async function replaceParent(f) {
  const prior = f.at("saved");
  await rename(f.at(widgets), prior);
  await mkdir(f.at(widgets));
  for (const name of await readdir(prior))
    await rename(join(prior, name), join(f.at(widgets), name));
}

test.for([
  ["missing receipt", (f) => unlink(f.external("receipt"))],
  ["receipt copy", (f) => replace(f.external("receipt"))],
  ["receipt link", (f) => link(f.external("receipt"), f.at("linked"))],
  ["custody permissions", (f) => chmod(f.reservation, 0o755)],
  ["receipt permissions", (f) => chmod(f.external("receipt"), 0o644)],
  [
    "custody copy",
    async (f) => {
      const old = f.reservation + ".old";
      await rename(f.reservation, old);
      await mkdir(f.reservation, { mode: 0o700 });
      for (const name of await readdir(old))
        await rename(join(old, name), f.external(name));
    },
  ],
  ["foreign claim", (f) => replace(f.external("claim"))],
  ["missing claim", (f) => unlink(f.external("claim"))],
  [
    "wrong receipt kind",
    async (f) =>
      writeFile(
        f.external("receipt"),
        canonical({ ...(await f.receipt()), kind: "first-generation" }),
      ),
  ],
  [
    "wrong plan",
    async (f) =>
      writeFile(
        f.external("receipt"),
        canonical({ ...(await f.receipt()), planDigest: hash("foreign") }),
      ),
  ],
  ["journal copy", (f) => replace(f.at(mutex))],
  ["bad journal MAC", (f) => appendFile(f.at(mutex), "!")],
  ["foreign writer", (f) => f.put(`${store}/unexpected.stage`, "unknown")],
  ["target swap", (f) => replace(f.at(index))],
  ["unchanged inode swap", (f) => replace(f.at(types))],
  ["lock swap", (f) => replace(f.at(lock))],
  ["parent swap", replaceParent],
  ["target link", (f) => link(f.at(index), f.at("linked"))],
  ["occupied create", (f) => f.put(schemas, f.output[schemas])],
  ["foreign output", (f) => f.put(widgets + "/manual.ts", "manual")],
  [
    "linked parent",
    async (f) => {
      await rename(f.at(widgets), f.at("saved"));
      await symlink(f.at("saved"), f.at(widgets));
    },
  ],
  [
    "stage swap",
    async (f) =>
      replace(
        f.at(`${store}/${(await f.receipt()).id}.runtime-transition/2.next`),
      ),
  ],
  [
    "non-prefix",
    async (f) =>
      rename(
        f.at(`${store}/${(await f.receipt()).id}.runtime-transition/3.next`),
        f.at(service),
      ),
  ],
])("drift after recovery preview: %s", async ([, change], ctx) => {
  const f = await setup(ctx);
  f.crash("renamed:1.next");
  const p = await f.preview();
  await change(f);
  await unchangedEvidence(f.root, async () => {
    await refused(f.recover(p));
    await refused(f.preview());
  });
  expect(await contents(f.at(index))).toBe(f.output[index]);
});

test.for(["removed", "replaced", "marker", "unchanged"])(
  "empty committed workspace: %s after preview",
  async (change, ctx) => {
    const f = await setup(ctx);
    f.crash("removed:5.undo");
    const path = f.at(`${store}/${(await f.receipt()).id}.runtime-transition`);
    expect(await readdir(path)).toEqual([]);
    const p = await f.preview();
    expect(p.action).toBe("cleanup");
    if (change === "unchanged") {
      expect(await f.recover(p)).toEqual({ action: "cleanup" });
      await f.clean();
    } else {
      if (change === "removed") await rmdir(path);
      if (change === "replaced") {
        await rename(path, f.at("saved"));
        await mkdir(path, { mode: 0o700 });
        expect((await stat(path)).ino).not.toBe(
          (await stat(f.at("saved"))).ino,
        );
      }
      if (change === "marker") {
        const marker = f.at(`${store}/.gitignore`);
        const before = await stat(marker);
        await replace(marker);
        expect((await stat(marker)).ino).not.toBe(before.ino);
        expect((await stat(marker)).mode).toBe(before.mode);
        expect(await contents(marker)).toBe("*\n");
      }
      await unchangedEvidence(f.root, async () => {
        if (change === "replaced") await refused(f.preview());
        else expect((await f.preview()).stateDigest).not.toBe(p.stateDigest);
        await refused(f.recover(p));
      });
    }
    await f.verify(5);
  },
);

test.for(["decision", "journal", "committed lock"])(
  "unknown commit: replaced %s cannot justify cleanup",
  async (what, ctx) => {
    const f = await setup(ctx);
    f.crash("published");
    const preview = await f.preview();
    await replace(
      what === "decision"
        ? f.external("decision")
        : f.at(what === "journal" ? mutex : lock),
    );
    await unchangedEvidence(f.root, async () => {
      await refused(f.recover(preview));
      await refused(f.preview());
    });
    await f.verify(5);
    expect(await readdir(f.reservation)).toContain("receipt");
  },
);

test.for(["parent", "target", "occupied", "receipt", "claim", "journal"])(
  "swap under mutex: %s",
  async (what, ctx) => {
    const f = await setup(ctx);
    let retained;
    await refused(
      f.apply(async (req) => {
        if (req.phase === "locked") {
          if (what === "parent") await replaceParent(f);
          if (what === "target") await replace(f.at(types));
          if (what === "occupied") await f.put(service, "foreign\n");
          if (what === "receipt" || what === "claim")
            await replace(f.external(what));
          if (what === "journal") await replace(f.at(mutex));
          if (["journal", "receipt", "claim"].includes(what))
            retained = await evidence(f.root);
        }
        return f.capture(req);
      }),
    );
    expect(await contents(f.at(lock))).toBe(f.files[lock]);
    if (what === "occupied")
      expect(await contents(f.at(service))).toBe("foreign\n");
    if (["journal", "receipt", "claim"].includes(what)) {
      expect(await evidence(f.root)).toEqual(retained);
      expect(await readdir(f.at(store))).toContain("project.lock");
      expect(await readdir(f.reservation)).toContain("receipt");
    } else await f.clean();
  },
);

test("late drift retains the live owner's journal; no same-process recovery", async (ctx) => {
  const f = await setup(ctx);
  await refused(
    f.apply((req) => {
      if (req.phase === "before-lock")
        f.subject.evidence.candidate.packages.carrierEntryDigest =
          hash("new bytes");
      return f.capture(req);
    }),
  );
  await f.verify(4);
  await unchangedEvidence(f.root, async () => {
    await busy(f.preview());
    await busy(f.apply());
  });
});

test("a retained external recovery claim alone blocks preview and execution", async (ctx) => {
  const f = await setup(ctx);
  f.crash("ready");
  const p = await f.preview();
  await writeFile(f.external("recovery"), "uncertain", {
    flag: "wx",
    mode: 0o600,
  });
  await unchangedEvidence(f.root, async () => {
    await busy(f.preview());
    await busy(f.recover(p));
    await busy(f.apply());
  });
});

test("receipt kinds cannot be exchanged; external custody is project specific", async (ctx) => {
  const f = await setup(ctx);
  const other = await setup(ctx);
  f.crash("ready");
  const r = await f.receipt();
  await unchangedEvidence(f.root, async () => {
    await refused(config.previewTransactionRecovery(f.root, r));
    await refused(sync.previewSyncTransactionRecovery(f.root, r));
    await refused(sync.previewFirstGenerationTransactionRecovery(f.root, r));
    const { stateDigest } = await f.preview();
    await refused(config.recoverTransaction(f.root, r, stateDigest));
    await refused(sync.recoverSyncTransaction(f.root, r, stateDigest));
    await refused(
      sync.recoverFirstGenerationTransaction(f.root, r, stateDigest),
    );
  });
  await rename(f.reservation, other.reservation);
  await unchangedEvidence(other.root, () => refused(other.preview()));
  await unchangedEvidence(f.root, () => refused(f.preview()));
  await f.verify(0);
  await other.verify(0);
});

// A previously prepared first generation can race an independently populated
// checkout. Restore the very same inodes before starting C2.
async function competingWriters(f, validate = () => true) {
  const { root, at, files } = f;
  const paths = [index, barrel, types, lock];
  for (const [i, path] of paths.entries())
    await rename(at(path), at(`saved-${i}`));
  const { projectBinding } = await sync.observeFirstGenerationWriter(root);
  const parents = await sync.observeFirstGenerationTargets(
    root,
    projectBinding,
    "src/generated",
    paths,
    0,
  );
  const first = await sync.prepareFirstGenerationTransaction(
    root,
    paths.map((file) => ({ file, beforeDigest: null, after: files[file] })),
    validate,
    () => true,
    () => true,
    { parents, projectBinding, planDigest: hash("first") },
  );
  for (const [i, path] of paths.entries())
    await rename(at(`saved-${i}`), at(path));
  const changes = [
    { file: "frontspan.config.json", before: "{}\n", after: "{ }\n" },
  ];
  const configReceipt = await config.prepareTransaction(root, changes);
  const syncReceipt = await sync.prepareSyncTransaction(
    root,
    [{ file: lock, beforeDigest: hash(files[lock]), after: files[lock] }],
    validate,
  );
  return {
    receipts: [configReceipt, syncReceipt, first],
    writers: [
      () => config.applyTransaction(root, configReceipt, changes, validate),
      () => sync.applySyncTransaction(root, syncReceipt),
      () => sync.applyFirstGenerationTransaction(root, first),
      () => config.recoverTransaction(root, configReceipt),
      () => sync.recoverSyncTransaction(root, syncReceipt, hash("preview")),
      () =>
        sync.recoverFirstGenerationTransaction(root, first, hash("preview")),
    ],
  };
}

test.for([
  "sync:receipt",
  "locked",
  "removed:project.lock",
  "recovery",
  "removed:claim",
])("external reservation blocks every writer at %s", async (cut, ctx) => {
  const f = await setup(ctx);
  const { writers } = await competingWriters(f);
  if (cut === "recovery") {
    f.crash("ready");
    f.crash("sync:recovery", await f.preview());
  } else f.crash(cut);
  await unchangedEvidence(f.root, async () => {
    for (const attempt of writers) await busy(attempt());
    await busy(f.apply());
  });
  await f.verify(cut.startsWith("removed:") ? 5 : 0);
});

test.for(["missing", "moved", "replaced"])(
  "retained project guard alone excludes all four writers: custody %s",
  async (change, ctx) => {
    const f = await setup(ctx);
    const { writers } = await competingWriters(f);
    f.crash("published");
    const guard = f.at(`${store}/${(await f.receipt()).id}.recover`);
    const p = await f.preview();
    f.crash(
      change === "missing" ? "removed:receipt" : "removed:project.lock",
      p,
    );
    await absent(f.at(mutex));
    const original = await stat(guard);
    expect(original.isDirectory()).toBe(true);
    if (change === "missing") await rmdir(f.reservation);
    else await rename(f.reservation, f.reservation + ".saved");
    if (change === "replaced") await mkdir(f.reservation, { mode: 0o700 });
    else await absent(f.reservation);
    // Use the actual committed lock, not the stale pre-transition Sync plan.
    const receipt = await sync.prepareSyncTransaction(
      f.root,
      [
        {
          file: lock,
          beforeDigest: hash(f.subject.candidateLock),
          after: f.files[lock],
        },
      ],
      () => true,
    );
    const excluded = (attempt) =>
      unchangedEvidence(f.root, () => busy(attempt()));
    await excluded(writers[0]); // configuration
    await excluded(() => sync.applySyncTransaction(f.root, receipt));
    await excluded(writers[2]); // first generation, before target validation
    await excluded(f.apply); // synthetic transition, before capture
    await excluded(f.preview);
    await excluded(() => f.recover(p));
    expect((await stat(guard)).ino).toBe(original.ino);
    await f.verify(5);
  },
);

async function caseRename(directory, name, alias) {
  const original = join(directory, name);
  const renamed = join(directory, alias);
  const { dev, ino, birthtimeNs } = await stat(original);
  await rename(original, renamed);
  const names = await readdir(directory);
  expect(names).toContain(alias);
  expect(names).not.toContain(name);
  const identity = { dev, ino, birthtimeNs };
  expect(await stat(renamed)).toMatchObject(identity);
  // Exercise actual alias lookup on the supported case-insensitive Mac volume.
  if (process.platform === "darwin")
    expect(await stat(original)).toMatchObject(identity);
  return identity;
}

test.for(
  ["config", "sync", "first-generation", "transition"].flatMap((kind) =>
    ["RECOVER", "recover", "absent"].map((suffix) => [kind, suffix]),
  ),
)("guard identity: %s after release, %s", async ([kind, suffix], ctx) => {
  const f = await setup(ctx);
  const { writers, receipts } = await competingWriters(f);
  // Discard leaves the exact approved baseline in place for a new transition.
  // Config and Sync exercise the original committed-cleanup counterexample.
  f.crash(kind === "transition" ? "ready" : "published");
  const p = await f.preview();
  const { id } = await f.receipt();
  const name = `${id}.recover`;
  const guard = f.at(`${store}/${id}.${suffix}`);
  let identity;
  if (suffix === "absent") {
    await f.recover(p);
    await f.clean();
  } else {
    f.crash("removed:project.lock", p);
    await rename(f.reservation, f.reservation + ".saved");
    if (suffix === "RECOVER")
      identity = await caseRename(f.at(store), name, `${id}.${suffix}`);
    else {
      const { dev, ino, birthtimeNs } = await stat(guard);
      identity = { dev, ino, birthtimeNs };
    }
    expect((await stat(guard)).isDirectory()).toBe(true);
  }
  await absent(f.at(mutex));
  await absent(f.reservation);
  let apply = writers[0];
  if (kind === "sync") {
    const receipt = await sync.prepareSyncTransaction(
      f.root,
      [
        {
          file: lock,
          beforeDigest: hash(f.subject.candidateLock),
          after: f.files[lock],
        },
      ],
      () => true,
    );
    apply = () => sync.applySyncTransaction(f.root, receipt);
  } else if (kind === "first-generation") {
    // Recreate the prepared receipt's vacant target set, not a stale plan.
    for (const file of [index, barrel, schemas, service, types, lock])
      await unlink(f.at(file));
    apply = writers[2];
  } else if (kind === "transition") apply = f.apply;
  const preview = () =>
    tx.preview(f.root, (req) => ({ ...f.capture(req), approval: null }));
  if (suffix === "absent") {
    if (kind === "transition") expect(await preview()).toBe(f.approved);
    expect(await apply()).toEqual({ status: "applied" });
    if (kind === "config")
      expect(await contents(f.at("frontspan.config.json"))).toBe("{ }\n");
    else if (kind === "transition") await f.verify(5);
    else expect(await contents(f.at(lock))).toBe(f.files[lock]);
    await f.clean();
    return;
  }
  const blocked = (attempt) => unchangedEvidence(f.root, () => busy(attempt()));
  await blocked(apply);
  if (kind === "transition") {
    await blocked(preview);
    await blocked(f.preview);
    await blocked(() => f.recover(p));
  } else {
    const i = ["config", "sync", "first-generation"].indexOf(kind);
    const inspect = [
      config.previewTransactionRecovery,
      sync.previewSyncTransactionRecovery,
      sync.previewFirstGenerationTransactionRecovery,
    ][i];
    await blocked(() => inspect(f.root, receipts[i]));
    await blocked(writers[i + 3]);
    if (kind === "first-generation")
      await blocked(() => sync.observeFirstGenerationWriter(f.root));
  }
  expect(await stat(guard)).toMatchObject(identity);
});

test.for(["admission", "recovery"])(
  "guard identity: external %s alias",
  async (kind, ctx) => {
    const f = await setup(ctx);
    f.crash("ready");
    const p = await f.preview();
    let name = "recovery";
    if (kind === "admission") {
      f.crash("admitted", p);
      name = (await readdir(f.reservation)).find((entry) =>
        entry.endsWith(".recover"),
      );
    } else
      await writeFile(f.external(name), "uncertain", {
        flag: "wx",
        mode: 0o600,
      });
    await caseRename(f.reservation, name, name.toUpperCase());
    await unchangedEvidence(f.root, async () => {
      await busy(f.preview());
      await busy(f.recover(p));
    });
  },
);

test("delayed contender cannot publish a guard after successful retirement", async (ctx) => {
  const f = await setup(ctx);
  f.crash("published");
  const p = await f.preview();
  let retired;
  await paused(f, "delayed", p, async () => {
    await f.recover(p);
    await f.clean();
    retired = await evidence(f.root);
  });
  expect(await evidence(f.root)).toEqual(retired);
  await f.clean();
});

test("competing transitions and recovery claims have a single winner", async (ctx) => {
  const f = await setup(ctx);
  const results = await Promise.allSettled([f.apply(), f.apply()]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  await f.clean();
  await f.verify(5);
  const g = await setup(ctx);
  g.crash("renamed:5.next");
  const p = await g.preview();
  const recoveries = await Promise.allSettled([g.recover(p), g.recover(p)]);
  expect(recoveries.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  await g.verify(0);
  await g.clean();
});

test.for(["config", "sync", "first-generation"])(
  "live %s mutex excludes transition and recovery",
  async (kind, ctx) => {
    const f = await setup(ctx);
    let blocked = false;
    const { writers } = await competingWriters(f, async () => {
      await unchangedEvidence(f.root, async () => {
        await busy(f.apply());
        await refused(f.preview());
        await refused(
          f.recover({ action: "discard", stateDigest: hash("other") }),
        );
      });
      if (kind === "config") {
        const other = await setup(ctx);
        await other.apply();
        await other.clean();
      }
      blocked = true;
      return true;
    });
    if (kind === "first-generation")
      for (const path of [index, barrel, types, lock]) await unlink(f.at(path));
    await writers[["config", "sync", "first-generation"].indexOf(kind)]();
    expect(blocked).toBe(true);
    await f.clean();
  },
);

test.for(["config", "sync", "first-generation"])(
  "live %s recovery blocks C2",
  async (kind, ctx) => {
    const f = await setup(ctx);
    if (kind === "first-generation")
      for (const file of Object.keys(f.files)) await unlink(f.at(file));
    const result = spawnSync(
      process.execPath,
      [
        child,
        JSON.stringify({
          root: f.root,
          cut: "legacy-apply",
          preview: { kind, files: f.files },
        }),
      ],
      { encoding: "utf8", timeout: 5000 },
    );
    expect(result.status, result.stderr).toBe(73);
    await paused(
      f,
      "legacy-recovery",
      { kind, receipt: JSON.parse(result.stdout) },
      async () => {
        await unchangedEvidence(f.root, async () => {
          await busy(f.apply());
          await busy(f.preview());
          await busy(
            f.recover({ action: "discard", stateDigest: hash("other") }),
          );
        });
      },
    );
    await f.clean();
  },
);

test("genuine config, Sync and first-generation receipts cannot authorize transition recovery", async (ctx) => {
  const f = await setup(ctx);
  const { receipts } = await competingWriters(f);
  f.crash("ready");
  const p = await f.preview();
  for (const receipt of receipts) {
    await writeFile(f.external("receipt"), canonical(receipt));
    await unchangedEvidence(f.root, async () => {
      await refused(f.preview());
      await refused(f.recover(p));
    });
  }
});

test.for(["transition", "recovery"])(
  "live %s excludes all other writers and recovery",
  async (phase, ctx) => {
    const f = await setup(ctx);
    const { writers } = await competingWriters(f);
    let attempts = 0;
    const contend = (p) =>
      unchangedEvidence(f.root, async () => {
        for (const attempt of writers) await busy(attempt());
        await busy(f.apply());
        await busy(f.preview());
        await busy(f.recover(p));
        attempts++;
      });
    if (phase === "transition")
      await f.apply(async (req) => {
        if (req.phase === "locked")
          await contend({ action: "discard", stateDigest: hash("stale") });
        return f.capture(req);
      });
    else {
      f.crash("renamed:5.next");
      const p = await f.preview();
      await paused(f, "active-recovery", p, () => contend(p));
    }
    expect(attempts).toBe(1);
    await f.clean();
    await f.verify(phase === "transition" ? 5 : 0);
  },
);
