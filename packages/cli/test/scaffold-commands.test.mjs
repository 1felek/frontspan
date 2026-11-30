import { mkdir, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { platform, versions } from "node:process";
import { Command } from "commander";
import { expect, test, vi } from "vitest";
import { runCli } from "../src/cli.ts";
import { registerScaffoldCommands } from "../src/scaffold-commands.ts";
import { runScaffold } from "../src/scaffold/service.ts";
import { approvals, existing, put, sandbox } from "./scaffold/fixtures.ts";

const digest = `sha256:${"a".repeat(64)}`;
const parent = resolve("synthetic-parent");

function harness() {
  const run = vi.fn(async () => {});
  const loadPresetEvidence = vi.fn(async () => ({ evidence: [] }));
  const program = new Command("frontspan")
    .configureOutput({ writeErr: () => {} })
    .exitOverride()
    .option("--cwd <project-root>")
    .option("--env <profile>")
    .option("--json")
    .option("--version");
  program.command("validate").action(() => {});
  registerScaffoldCommands(program, {
    resolveRoot: (root) => resolve(root ?? parent),
    readValidationSelection: () => ({
      profile: "dev",
      environmentProfile: "dev",
    }),
    run,
    loadPresetEvidence,
    showVersion: () => {},
  });
  return {
    parse: (args) => program.parseAsync(args, { from: "user" }),
    json: () => program.opts().json,
    run,
    loadPresetEvidence,
  };
}

test.each([
  {
    args: ["init"],
    expected: { operation: "init", projectRoot: parent, modules: [] },
  },
  {
    args: ["create", "sample-catalog"],
    expected: {
      operation: "create",
      projectName: "sample-catalog",
      projectRoot: resolve(parent, "sample-catalog"),
      modules: [],
    },
  },
  {
    args: ["add", "query"],
    expected: {
      operation: "add",
      projectRoot: parent,
      modules: ["query"],
      profile: "dev",
      environmentProfile: "dev",
    },
  },
])(
  "$args sends a preview request with the selected root",
  async ({ args, expected }) => {
    const { parse, run, loadPresetEvidence } = harness();
    await parse(args);
    expect(run).toHaveBeenCalledExactlyOnceWith(expected, loadPresetEvidence);
    expect(loadPresetEvidence).not.toHaveBeenCalled();
  },
);

test("uses an explicit parent for create and submits the exact digest only on apply", async () => {
  const { parse, run, json, loadPresetEvidence } = harness();
  const root = resolve("another-parent");
  await parse([
    "--cwd",
    root,
    "create",
    "synthetic",
    "--package-manager",
    "pnpm",
    "--apply",
    "--json",
    "--approve",
    digest,
  ]);
  expect(run).toHaveBeenCalledExactlyOnceWith(
    {
      projectRoot: resolve(root, "synthetic"),
      operation: "create",
      projectName: "synthetic",
      modules: [],
      packageManager: "pnpm",
      apply: true,
      approvedDigest: digest,
    },
    loadPresetEvidence,
  );
  expect(json()).toBe(true);
});

test.each([
  ["init", "--apply"],
  ["init", "--approve", digest],
  ["init", "--apply", "--approve", "synthetic-invalid"],
  ["init", "--apply", "--apply", "--approve", digest],
  ["init", "--apply", "--approve", digest, "--approve", digest],
  ["init", "--package-manager", "yarn"],
  ["init", "--package-manager", "npm", "--package-manager", "pnpm"],
  ["init", "--install"],
  ["init", "--env", "dev"],
  ["create", "synthetic", "--env", "dev"],
  ["create", "../synthetic"],
  ["create", "synthetic/child"],
  ["create", "synthetic\n"],
  ["add"],
  ["add", ""],
  ["validate", "--apply", "--approve", digest],
  ["init", "--version", "--apply", "--approve", digest],
])("invalid scaffold input %j never reaches the service", async (...args) => {
  const { parse, run, json } = harness();
  await expect(parse([...args, "--json"])).rejects.toMatchObject({
    name: "CommanderError",
  });
  expect(run).not.toHaveBeenCalled();
  expect(json()).toBe(true);
});

async function cli(cwd, args, trusted = {}, { json = true, evidence } = {}) {
  let out = "";
  let err = "";
  const code = await runCli(json ? [...args, "--json"] : args, {
    version: "0.0.0",
    nodeVersion: versions.node,
    resolveRoot: (root) => resolve(cwd, root ?? "."),
    readEnvironmentProfile: () => undefined,
    loadPresetEvidence:
      evidence ??
      (async () => {
        throw new Error("No approved evidence fixture");
      }),
    runScaffold: (request, loadEvidence) =>
      runScaffold(request, loadEvidence, {
        approvedInputs: approvals,
        ...trusted,
      }),
    writeOut: (text) => {
      out += text;
    },
    writeErr: (text) => {
      err += text;
    },
  });
  return { code, out, err, result: json ? JSON.parse(out) : undefined };
}

const localPosix = ["darwin", "linux"].includes(platform);

test.skipIf(!localPosix)(
  "renders a reviewable create plan, rejects drift, and applies only its fresh exact digest",
  async () => {
    const root = await sandbox();
    const name = "synthetic-child";
    const target = join(root, name);
    const flags = ["create", name];
    const preview = await cli(root, flags);
    expect(preview).toMatchObject({
      code: 1,
      err: "",
      result: {
        schemaVersion: 1,
        ok: true,
        command: "create",
        status: "preview",
        planDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
      },
    });
    expect(await readdir(root)).toEqual([]);
    const human = await cli(root, flags, {}, { json: false });
    expect(human).toMatchObject({ code: 1, err: "" });
    expect(human.out).toContain(
      `--apply --approve ${preview.result.planDigest}`,
    );
    expect(human.out).toContain(
      "Dependency (devDependencies): add @frontspan/cli@",
    );
    expect(human.out).toContain(
      "Dependency (dependencies): add @frontspan/core@",
    );
    await mkdir(target);
    const stale = await cli(root, [
      ...flags,
      "--apply",
      "--approve",
      preview.result.planDigest,
    ]);
    expect(stale).toMatchObject({
      code: 2,
      result: {
        ok: false,
        status: "blocked",
        diagnostics: [{ code: "SCAFFOLD_STALE_PLAN" }],
      },
    });
    expect(await readdir(target)).toEqual([]);
    const fresh = await cli(root, flags);
    expect(fresh.result.planDigest).not.toBe(preview.result.planDigest);
    const applied = await cli(root, [
      ...flags,
      "--apply",
      "--approve",
      fresh.result.planDigest,
    ]);
    expect(applied).toMatchObject({
      code: 0,
      err: "",
      result: {
        ok: true,
        status: "applied",
        data: { steps: [{ step: "create", state: "completed" }] },
      },
    });
    expect(
      JSON.parse(await readFile(join(target, "frontspan.config.json"), "utf8"))
        .project,
    ).toEqual({ name });
  },
);

test.skipIf(!localPosix)(
  "preserves structured partial status and redacts fixture installer failures",
  async () => {
    const root = await existing();
    const fixtureInstall = {
      manager: "npm",
      artifactDigest: digest,
      consent: true,
      verify: async () => {},
      install: async () => {
        throw new Error("synthetic-private-failure");
      },
    };
    const preview = await cli(root, ["init"], { fixtureInstall });
    expect(preview.code, preview.out).toBe(1);
    const applied = await cli(
      root,
      ["init", "--apply", "--approve", preview.result.planDigest],
      { fixtureInstall },
    );
    expect(applied).toMatchObject({
      code: 2,
      err: "",
      result: {
        schemaVersion: 1,
        ok: false,
        command: "init",
        status: "partial",
        diagnostics: [{ code: "SCAFFOLD_INSTALL_PARTIAL" }],
        data: {
          steps: [
            { step: "create", state: "completed" },
            { step: "manifest", state: "completed" },
            { step: "install", state: "failed" },
          ],
          created: ["frontspan.config.json"],
          incomplete: null,
        },
      },
    });
    expect(applied.out).not.toContain(root);
    expect(applied.out).not.toContain("synthetic-private-failure");
    expect(
      JSON.parse(await readFile(join(root, "frontspan.config.json"), "utf8"))
        .schemaVersion,
    ).toBe(1);
  },
);

test.skipIf(!localPosix)(
  "add uses the explicit #25 provider and refuses replacement without a receipt holder",
  async () => {
    const root = await existing();
    const config = '{"schemaVersion":1,"project":{"name":"synthetic-catalog"}}';
    await put(root, "frontspan.config.json", config);
    const evidence = vi.fn(async () => ({
      evidence: [],
      verifyInstall: async () => {},
    }));
    const args = [
      "add",
      "codegen",
      "--preset-evidence",
      "/synthetic-independent-approval.json",
    ];
    const preview = await cli(root, args, {}, { evidence });
    expect(preview.code, preview.out).toBe(1);
    expect(evidence).toHaveBeenCalledExactlyOnceWith(
      root,
      "/synthetic-independent-approval.json",
    );
    const apply = [...args, "--apply", "--approve", preview.result.planDigest];
    const blocked = await cli(root, apply, {}, { evidence });
    expect(blocked).toMatchObject({
      code: 2,
      result: {
        status: "blocked",
        diagnostics: [{ code: "SCAFFOLD_RECEIPT_REQUIRED" }],
      },
    });
    expect(await readFile(join(root, "frontspan.config.json"), "utf8")).toBe(
      config,
    );
    const retainConfigReceipt = vi.fn(async () => {});
    const success = await cli(
      root,
      apply,
      { retainConfigReceipt },
      { evidence },
    );
    expect(success).toMatchObject({
      code: 0,
      result: {
        status: "applied",
        data: {
          steps: [
            { step: "config", state: "completed" },
            { step: "manifest", state: "completed" },
          ],
        },
      },
    });
    expect(retainConfigReceipt).toHaveBeenCalledTimes(1);
    expect(
      JSON.parse(await readFile(join(root, "frontspan.config.json"), "utf8"))
        .modules.codegen,
    ).toBe(true);
  },
);

test("a missing approval value cannot borrow a positional value across --json", async () => {
  const { parse, run, json } = harness();
  await expect(
    parse(["init", "--apply", "--approve", "--json", digest]),
  ).rejects.toMatchObject({ name: "CommanderError" });
  expect(run).not.toHaveBeenCalled();
  expect(json()).toBe(true);
});
