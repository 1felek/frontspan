import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { validateProject } from "../src/validation.ts";

const rootFile = "frontspan.config.json";
const rootConfig = { schemaVersion: 1, project: { name: "synthetic" } };
const pin = { package: "synthetic-preset", version: "1.0.0" };
const packageDirectory = "node_modules/synthetic-preset";
const presetFile = "frontspan-preset.json";
const approvedBytes = '{"schemaVersion":1,"defaults":{},"policy":{}}';
const approvedEvidence = [
  {
    ...pin,
    packageDirectory,
    expectedDigest:
      "sha256:" + createHash("sha256").update(approvedBytes).digest("hex"),
  },
];
const noEvidence = async () => ({ evidence: [] });
let projectRoot;

const put = (path, value) =>
  writeFile(join(projectRoot, path), JSON.stringify(value));

beforeEach(async () => {
  projectRoot = await mkdtemp(join(tmpdir(), "frontspan-cli-validation-"));
  await put(rootFile, rootConfig);
  await mkdir(join(projectRoot, "frontspan/environments"), { recursive: true });
  await put("frontspan/environments/dev.json", {
    schemaVersion: 1,
    name: "dev",
  });
});

afterEach(async () => {
  await rm(projectRoot, { recursive: true, force: true });
});

test("returns only the validated profile, including null for base config", async () => {
  expect(await validateProject({ projectRoot }, noEvidence)).toEqual({
    ok: true,
    profile: null,
  });
  for (const selection of [
    { profile: "dev" },
    { environmentProfile: "dev" },
    { profile: "dev", environmentProfile: "dev" },
  ]) {
    expect(
      await validateProject({ projectRoot, ...selection }, noEvidence),
    ).toEqual({ ok: true, profile: "dev" });
  }
});

test.each([
  { profile: "dev", environmentProfile: "synthetic-mismatch" },
  { environmentProfile: "synthetic-mismatch" },
])(
  "rejects conflicting or unknown profiles without echoing the input",
  async (selection) => {
    const result = await validateProject(
      { projectRoot, ...selection },
      noEvidence,
    );
    expect(result).toMatchObject({
      ok: false,
      diagnostics: [{ code: "CFG_PROFILE_INVALID" }],
    });
    expect(JSON.stringify(result)).not.toContain("synthetic-mismatch");
  },
);

test("does not discover configuration in an ancestor of the selected root", async () => {
  const nested = join(projectRoot, "nested");
  await mkdir(nested);
  const result = await validateProject(
    { projectRoot: nested },
    async (root) => {
      expect(root).toBe(nested);
      return { evidence: [] };
    },
  );
  expect(result).toMatchObject({
    ok: false,
    diagnostics: [{ code: "CFG_MISSING_ROOT" }],
  });
});

test("does not echo or rewrite malformed input or create project files", async () => {
  const file = join(projectRoot, rootFile);
  const original = '{"synthetic-private-payload":';
  await writeFile(file, original);
  const entriesBefore = (
    await readdir(projectRoot, { recursive: true })
  ).sort();

  const result = await validateProject({ projectRoot }, noEvidence);
  expect(result).toMatchObject({
    ok: false,
    diagnostics: [
      { code: "CFG_INVALID_JSON", document: "root", phase: "parse" },
    ],
  });
  expect(JSON.stringify(result)).not.toContain("synthetic-private-payload");
  expect(JSON.stringify(result)).not.toContain(projectRoot);
  expect(await readFile(file, "utf8")).toBe(original);
  expect((await readdir(projectRoot, { recursive: true })).sort()).toEqual(
    entriesBefore,
  );
});

test("requires independent evidence even with an installed exact preset", async () => {
  await put(rootFile, { ...rootConfig, presets: [pin] });
  await mkdir(join(projectRoot, packageDirectory), { recursive: true });
  await put(join(packageDirectory, "package.json"), {
    name: pin.package,
    version: pin.version,
    exports: { [`./${presetFile}`]: `./${presetFile}` },
  });
  const installed = join(projectRoot, packageDirectory, presetFile);
  await writeFile(installed, approvedBytes);

  expect(await validateProject({ projectRoot }, noEvidence)).toMatchObject({
    ok: false,
    diagnostics: [{ code: "CFG_PRESET_EVIDENCE" }],
  });
  const trustedEvidence = async () => ({ evidence: approvedEvidence });
  expect(await validateProject({ projectRoot }, trustedEvidence)).toEqual({
    ok: true,
    profile: null,
  });

  const tamperedBytes = approvedBytes + "\n";
  await writeFile(installed, tamperedBytes);
  expect(await validateProject({ projectRoot }, trustedEvidence)).toMatchObject(
    {
      ok: false,
      diagnostics: [{ code: "CFG_PRESET_INTEGRITY" }],
    },
  );
  expect(await readFile(installed, "utf8")).toBe(tamperedBytes);
});

test("does not publish successful validation when the install recheck fails", async () => {
  const result = await validateProject({ projectRoot }, async () => ({
    evidence: [],
    verifyInstall: async () => {
      throw new Error("synthetic-private-change");
    },
  }));
  expect(result).toMatchObject({
    ok: false,
    diagnostics: [{ code: "CLI_PRESET_EVIDENCE_UNAVAILABLE" }],
  });
  expect(JSON.stringify(result)).not.toContain("synthetic-private-change");
});

test("fails closed without exposing evidence-provider error details", async () => {
  const result = await validateProject({ projectRoot }, async () => {
    throw new Error(`synthetic-private-token: ${projectRoot}`);
  });
  expect(result).toEqual({
    ok: false,
    diagnostics: [
      {
        code: "CLI_PRESET_EVIDENCE_UNAVAILABLE",
        severity: "error",
        message: "Could not obtain approved frozen preset evidence.",
      },
    ],
  });
});
