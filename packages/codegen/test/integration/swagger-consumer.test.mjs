import { spawnSync } from "node:child_process";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import ts from "typescript";
import { expect, test } from "vitest";
import { finalizeArtifacts } from "../../src/artifacts/index.js";
import { planGeneration } from "../../src/plan/index.js";
import { generateDirectServices } from "../../src/services/generate.js";
import { directOperationDigest } from "../../src/services/admission.js";
import {
  regeneratePinned,
  verifyArtifactBytes,
} from "../../src/sync/regenerate.js";
import { verifySnapshot } from "../../src/sync/snapshot.js";
import { emitTypeArtifacts } from "../../src/types/index.js";
import {
  bytes as snapshotBytes,
  canonical,
  digest,
} from "../sync/snapshot-fixture.mjs";
import { runConsumer } from "./run-consumer.mjs";
import { verifyEligible } from "./eligible-swagger.mjs";

const require = createRequire(import.meta.url);
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const oracle = JSON.parse(read("../expectations/sprint-2-swagger.json"));
const importer = fileURLToPath(new URL("../../../openapi/", import.meta.url));
const consumer = {
  positive: { path: "consumer.ts", content: read("./swagger.consumer.ts.txt") },
};

function replay(includeSnapshot = false) {
  const manifest = require.resolve("vitest/package.json");
  const bin = resolve(dirname(manifest), require(manifest).bin.vitest);
  const spool = mkdtempSync(join(tmpdir(), "frontspan-s3-handoff-"));
  const file = join(spool, "selected.json");
  try {
    const child = spawnSync(
      process.execPath,
      [bin, "run", "--no-cache", "test/integration/codegen-bridge.test.mjs"],
      {
        cwd: importer,
        encoding: "utf8",
        timeout: 28_000,
        killSignal: "SIGKILL",
        maxBuffer: 1024 ** 2,
        env: {
          CI: "true",
          NO_COLOR: "1",
          NODE_DISABLE_COMPILE_CACHE: "1",
          FRONTSPAN_S3_CODEGEN_BRIDGE: "1",
          FRONTSPAN_S3_CODEGEN_BRIDGE_FILE: file,
          ...(includeSnapshot ? { FRONTSPAN_S4_SNAPSHOT_BRIDGE: "1" } : {}),
        },
      },
    );
    if (child.error) throw child.error;
    expect(child.status, child.stderr || child.stdout).toBe(0);
    expect(statSync(file).size).toBeLessThanOrEqual(1024 ** 2);
    const rows = JSON.parse(readFileSync(file, "utf8"));
    for (const row of Object.values(rows)) {
      if (row.ok === true) {
        expect(Object.keys(row).sort()).toEqual(["ok", "value"]);
        expect(Object.keys(row.value).sort()).toEqual([
          "generatedRoot",
          "ir",
          ...(row.value.snapshot && includeSnapshot ? ["snapshot"] : []),
        ]);
      } else {
        expect(row.ok).toBe(false);
        expect(Object.keys(row).sort()).toEqual(["diagnostics", "ok", "stage"]);
        for (const diagnostic of row.diagnostics)
          expect(Object.keys(diagnostic).sort()).toEqual([
            "code",
            "phase",
            "severity",
          ]);
      }
    }
    return rows;
  } finally {
    rmSync(spool, { recursive: true, force: true });
  }
}

function pass(outcome) {
  expect(outcome.ok, JSON.stringify(outcome.diagnostics)).toBe(true);
  return outcome.value;
}

function fail(outcome, code, phase) {
  expect(outcome).toMatchObject({
    ok: false,
    diagnostics: [expect.objectContaining({ code, phase, severity: "error" })],
  });
  expect(outcome).not.toHaveProperty("value");
  expect(runConsumer(outcome)).toEqual({ staged: false });
}

function generate(input) {
  const plan = planGeneration(input);
  if (!plan.ok) return plan;
  const drafts = emitTypeArtifacts(input, plan.value);
  if (!drafts.ok) return drafts;
  const artifacts = finalizeArtifacts(plan.value, drafts.value);
  return artifacts.ok ? { ...artifacts, plan: plan.value } : artifacts;
}

function checkOracle(input, { value, plan }) {
  const endpoints = Object.entries(oracle.endpoints);
  expect(Object.keys(input.ir.endpoints).sort()).toEqual(
    endpoints.map(([id]) => id).sort(),
  );
  expect(input.generatedRoot).toBe(oracle.generatedRoot);
  for (const [id, expected] of endpoints) {
    const endpoint = input.ir.endpoints[id];
    const source =
      input.ir.sources[endpoint.source.resourceId].operations[
        endpoint.source.operationId
      ];
    expect(source).toMatchObject({
      method: expected.sourceMethod,
      path: expected.sourcePath,
    });
    for (const [role, exportName] of [
      ["input", expected.inputSymbol],
      ["data", expected.dataSymbol],
    ]) {
      expect(plan.symbols).toContainEqual({
        owner: ["endpoint", id],
        role,
        exportName,
        path: expected.artifact,
      });
    }
  }
  expect(
    Object.fromEntries(
      plan.symbols
        .filter(({ role }) => role === "model")
        .map(({ exportName, path }) => [exportName, path]),
    ),
  ).toEqual(oracle.modelArtifacts);
  expect(
    plan.symbols
      .filter(({ role }) => role === "namespace")
      .map(({ exportName }) => exportName)
      .sort(),
  ).toEqual(oracle.rootNamespaces);
  expect(value.map(({ path }) => path)).toEqual(
    [
      "catalog/index.ts",
      "catalog/types.ts",
      "index.ts",
      "orders/index.ts",
      "orders/types.ts",
      "shared/index.ts",
      "shared/types.ts",
    ].map((path) => `${oracle.generatedRoot}/${path}`),
  );
  for (const artifact of value) {
    expect(artifact.digest).toBe(
      `sha256:${createHash("sha256").update(artifact.content, "utf8").digest("hex")}`,
    );
    expect(artifact.content).not.toMatch(/\b(?:AuditRecord|any)\b/u);
    const expected = oracle.imports[artifact.path];
    if (!expected) continue;
    const source = ts.createSourceFile(
      artifact.path,
      artifact.content,
      ts.ScriptTarget.ES2024,
    );
    const imported = source.statements.find(
      (node) =>
        ts.isImportDeclaration(node) &&
        node.moduleSpecifier.text === expected.from,
    );
    expect(imported?.importClause?.isTypeOnly).toBe(true);
    const names = imported.importClause.namedBindings.elements.map(
      ({ name }) => name.text,
    );
    expect(names).toEqual(expect.arrayContaining(expected.namesInclude));
  }
}

function checkServiceRefusals(input, inputDigest) {
  const ids = Object.keys(input.ir.endpoints);
  const policyDigest = `sha256:${"6".repeat(64)}`;
  for (const id of ids) {
    const endpoint = input.ir.endpoints[id];
    const operation =
      input.ir.sources[endpoint.source.resourceId].operations[
        endpoint.source.operationId
      ];
    expect(endpoint.query.kind).toBe("none");
    const operationDigest = directOperationDigest(input.ir, endpoint);
    if (operation.method === "GET") {
      expect(operation.security).toEqual([]);
      expect(operation.responses[0].headers).toHaveProperty("X-Trace");
      expect(operationDigest).toMatch(/^sha256:/u);
    } else {
      expect(operation.security).toEqual([{ CatalogKey: [] }]);
      expect(operationDigest).toBeUndefined();
    }
    // Exercise the admission refusal, not a trusted grant for this corpus. The
    // fake proof must not manufacture compatibility by stripping headers/auth.
    const admissions = new Map([
      [
        id,
        {
          access: "public-direct",
          policyRef: endpoint.policyRef,
          policyDigest,
          inputDigest,
          operationDigest: operationDigest ?? `sha256:${"0".repeat(64)}`,
          source: {
            ...endpoint.source,
            method: operation.method,
            path: operation.path,
            swaggerBasePath: "/",
          },
          mandatoryChecks: "input-and-json-data",
        },
      ],
    ]);
    fail(
      generateDirectServices(input, [id], { policyDigest, admissions }),
      "GEN_SERVICE_UNSUPPORTED",
      "generate",
    );
  }
}

const simple = (result) =>
  result.value.map(({ path, content, digest }) => ({ path, content, digest }));

test(
  "real Swagger bridge repeats both formats, or refuses before staging on unavailable hosts",
  { timeout: 75_000 },
  () => {
    const first = replay(true);
    if (Object.hasOwn(first, "unavailable")) {
      expect(
        process.env.FRONTSPAN_S3_REQUIRE_IMPORTER,
        "The reviewed macOS worker must be available for this replay.",
      ).not.toBe("1");
      expect(Object.keys(first)).toEqual(["unavailable"]);
      expect(first.unavailable.stage).toBe("import");
      fail(first.unavailable, "OAS_VALIDATOR_UNAVAILABLE", "parse");
      return;
    }
    const second = replay(true);
    expect(second).toEqual(first);
    const baseline = {};
    for (const format of ["json", "yaml", "reordered"]) {
      const input = pass(first[format]);
      const generated = generate(input);
      pass(generated);
      const repeated = generate(pass(second[format]));
      expect(repeated).toEqual(generated);
      checkOracle(input, generated);
      checkServiceRefusals(input, generated.plan.inputDigest);
      expect(runConsumer(generated, consumer, true)).toEqual({ staged: true });
      expect(runConsumer(repeated, consumer, true)).toEqual({ staged: true });
      baseline[format] = generated;
    }
    expect(simple(baseline.yaml)).toEqual(simple(baseline.json));
    expect(baseline.reordered).toEqual(baseline.json);
    const raw = ["json", "yaml", "reordered"].map(
      (key) => first[key].value.ir.sources["catalog-order"].documentDigest,
    );
    expect(new Set(raw).size).toBe(3);
    const eligibleJson = pass(first["eligible-json"]);
    const eligibleYaml = pass(first["eligible-yaml"]);
    for (const input of [eligibleJson, eligibleYaml]) {
      const verified = pass(
        verifySnapshot("catalog-order", snapshotBytes(input.snapshot)),
      );
      expect(verified.selectedIR.endpoints).toEqual(input.ir.endpoints);
      expect(
        Object.keys(verified.snapshot.source.operations).length,
      ).toBeGreaterThan(
        Object.keys(verified.selectedIR.sources["catalog-order"].operations)
          .length,
      );
      expect(verified.selectedIR.sources).toEqual(input.ir.sources);
    }
    const annotated = pass(first["eligible-annotated-json"]);
    const anno =
      "Synthetic annotation must not be pinned or emitted by replay.";
    expect(
      generate(annotated).value.some(({ content }) => content.includes(anno)),
    ).toBe(true);
    const snapshot = snapshotBytes(annotated.snapshot);
    expect(snapshot.toString()).not.toContain(anno);
    const { selectedIR, resourcePin, endpointPins } = pass(
      verifySnapshot("catalog-order", snapshot),
    );
    const sanitized = generate({
      ir: selectedIR,
      generatedRoot: annotated.generatedRoot,
    });
    expect(sanitized.value.some(({ content }) => content.includes(anno))).toBe(
      false,
    );
    const toolchain = {
      emitter: "0.0.0",
      formatter: "3.10.1",
      frontspan: "0.0.0",
      parser: "1.18.1",
    };
    const settings = {
      configDigest: digest("synthetic reviewed config"),
      generatedRoot: annotated.generatedRoot,
      policyDigest: digest("synthetic public policy"),
      toolchain,
      profile: { mode: "types" },
    };
    const lock = {
      lockVersion: 1,
      irVersion: 1,
      configSchemaVersion: 1,
      toolchain,
      policyDigest: settings.policyDigest,
      resources: { "catalog-order": resourcePin },
      endpoints: endpointPins,
      generationInputDigest: digest(
        canonical({
          version: 1,
          configDigest: settings.configDigest,
          generatedRoot: settings.generatedRoot,
          policyDigest: settings.policyDigest,
          toolchain,
          planInputDigest: sanitized.plan.inputDigest,
        }),
      ),
      artifacts: Object.fromEntries(
        sanitized.value.map(({ path, kind, owners, content }) => [
          path,
          {
            kind,
            owners: owners.toSorted(([ak, av], [bk, bv]) =>
              ak < bk || (ak === bk && av < bv) ? -1 : 1,
            ),
            digest: digest(content),
          },
        ]),
      ),
    };
    const held = new Map([["catalog-order", snapshot]]);
    const fresh = pass(regeneratePinned(snapshotBytes(lock), held, settings));
    expect(fresh.artifacts).toEqual(sanitized.value);
    pass(
      verifyArtifactBytes(
        fresh.lock,
        new Map(
          sanitized.value.map(({ path, content }) => [
            path,
            Buffer.from(content),
          ]),
        ),
      ),
    );
    expect(eligibleJson.ir.sources["catalog-order"].documentDigest).not.toBe(
      eligibleYaml.ir.sources["catalog-order"].documentDigest,
    );
    expect(verifyEligible(eligibleJson, pass(second["eligible-json"]))).toEqual(
      verifyEligible(eligibleYaml, pass(second["eligible-yaml"])),
    );
    expect(first["invalid-config"].stage).toBe("config");
    fail(first["invalid-config"], "CFG_SCHEMA_INVALID", "config");
    expect(first["wrong-authority"].stage).toBe("authorize");
    fail(first["wrong-authority"], "TEST_ROOT_NOT_AUTHORIZED", "load");
    expect(first["invalid-document"].stage).toBe("import");
    fail(first["invalid-document"], "OAS_ORIGINAL_INVALID", "parse");
    fail(generate(pass(first.collision)), "GEN_SYMBOL_COLLISION", "generate");
    const empty = pass(first["empty-success"]);
    pass(planGeneration(empty));
    fail(generate(empty), "GEN_RESPONSE_UNSUPPORTED", "generate");
  },
);
