#!/usr/bin/env node
import { resolve } from "node:path";
import process from "node:process";
import metadata from "../package.json" with { type: "json" };
import { runCli } from "../dist/cli.js";

process.exitCode = await runCli(process.argv.slice(2), {
  version: metadata.version,
  resolveRoot: (explicitRoot) => resolve(explicitRoot ?? "."),
  readEnvironmentProfile: () => process.env.FRONTSPAN_ENV,
  // No offline evidence adapter is wired yet; core rejects all authored preset pins.
  loadPresetEvidence: async () => [],
  writeOut: (text) => process.stdout.write(text),
  writeErr: (text) => process.stderr.write(text),
});
