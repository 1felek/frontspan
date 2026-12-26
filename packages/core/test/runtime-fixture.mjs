import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { canonical } from "../src/generation-evidence.js";
import { preflightRuntimeTransition } from "../preflight/runtime-preflight.js";

const hash = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const lock = "frontspan/frontspan.lock.json";
const index = "src/generated/index.ts";
const dir = "src/generated/widgets";
const barrel = `${dir}/index.ts`;
const types = `${dir}/types.ts`;
const schemas = `${dir}/schemas.ts`;
const service = `${dir}/service.ts`;
const json = (value) => canonical(value) + "\n";
const clear = async () => "clear";

// Opaque synthetic replay output, not service generation or admission.
export async function fixture({ onTestFinished }) {
  const sandbox = await mkdtemp(join(tmpdir(), "frontspan-transition-"));
  onTestFinished(() => rm(sandbox, { recursive: true, force: true }));
  const root = join(sandbox, "checkout");
  const at = (path) => join(root, path);
  const put = async (path, bytes) => {
    await mkdir(dirname(at(path)), { recursive: true, mode: 0o700 });
    await writeFile(at(path), bytes);
  };
  const old = { [types]: "types\n", [index]: "root\n", [barrel]: "old\n" };
  const output = {
    ...old,
    [barrel]: "new\n",
    [service]: "service\n",
    [schemas]: "schemas\n",
  };
  const domain = [["domain", "widgets"]];
  const endpoint = [["endpoint", "widgets.read"]];
  const models = [
    ...endpoint,
    ["schema", '["widgets","root","/definitions/Widget"]'],
  ];
  const pin = (path, kind, owners) => ({
    kind,
    owners,
    digest: hash(output[path]),
  });
  const baseline = {
    lockVersion: 1,
    irVersion: 1,
    configSchemaVersion: 1,
    toolchain: {
      emitter: "0.0.0",
      formatter: "0.0.0",
      parser: "1.5.0",
      frontspan: "0.0.0",
    },
    generationInputDigest: hash("old"),
    policyDigest: hash("policy"),
    resources: {
      widgets: {
        rawDigest: hash("raw"),
        sourceDigest: hash("source"),
        snapshotDigest: hash("snapshot"),
        sourceVersion: "2.0",
      },
    },
    endpoints: {
      "widgets.read": {
        sourceOperationId: '["widgets","GET","/widgets/{id}"]',
        exposedDigest: hash("exposed"),
      },
    },
    artifacts: {
      [index]: pin(index, "barrel", domain),
      [barrel]: { ...pin(barrel, "barrel", domain), digest: hash(old[barrel]) },
      [types]: pin(types, "types", models),
    },
  };
  const candidate = globalThis.structuredClone(baseline);
  candidate.generationInputDigest = hash("new");
  candidate.artifacts[barrel].digest = hash(output[barrel]);
  candidate.artifacts[service] = pin(service, "service", endpoint);
  candidate.artifacts[schemas] = pin(schemas, "schemas", models);
  const files = { ...old, [lock]: json(baseline) };
  for (const [path, bytes] of Object.entries(files)) await put(path, bytes);
  const preview = (custody = clear) =>
    preflightRuntimeTransition(
      root,
      json(baseline),
      json(candidate),
      output,
      custody,
    );
  return { root, at, put, files, baseline, candidate, output, preview };
}
