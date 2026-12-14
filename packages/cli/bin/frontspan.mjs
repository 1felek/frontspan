#!/usr/bin/env node
import { resolve } from "node:path";
import process from "node:process";
import metadata from "../package.json" with { type: "json" };
import { runCli } from "../dist/cli.js";
import { loadApprovedPresetEvidence } from "../dist/preset-evidence.js";

process.exitCode = await runCli(process.argv.slice(2), {
  version: metadata.version,
  nodeVersion: process.versions.node,
  resolveRoot: (explicitRoot) => resolve(explicitRoot ?? "."),
  readEnvironmentProfile: () => process.env.FRONTSPAN_ENV,
  loadPresetEvidence: loadApprovedPresetEvidence,
  runScaffold: async (request, loadPresetEvidence) => {
    const { runScaffold } = await import("../dist/scaffold/service.js");
    return runScaffold(request, loadPresetEvidence);
  },
  runStudio: async (request, loadEvidence) => {
    const { launchStudio } = await import("../dist/studio-launch.mjs");
    return launchStudio(request, loadEvidence, metadata.version);
  },
  writeOut: (text) => process.stdout.write(text),
  writeErr: (text) => process.stderr.write(text),
});
