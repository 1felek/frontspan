import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { planGeneration } from "../../src/plan/index.js";
import { generateQueryHelpers } from "../../src/query/index.js";
import { directOperationDigest } from "../../src/services/admission.js";
import { runQueryConsumer } from "../query/stage-consumer.mjs";

const selections = [
  {
    endpointId: "widgets.read-widget",
    keySafeParameters: ["path.id", "query.limit", "query.zone"],
  },
  { endpointId: "widgets.create-widget" },
  { endpointId: "widgets.archive-widget" },
];
const routes = {
  "widgets.read-widget": {
    method: "GET",
    path: "/widgets/{id}",
    status: "200",
    query: { kind: "query" },
  },
  "widgets.create-widget": {
    method: "POST",
    path: "/widgets",
    status: "201",
    query: { kind: "mutation" },
  },
  "widgets.archive-widget": {
    method: "POST",
    path: "/widgets/archive",
    status: "204",
    query: { kind: "mutation" },
  },
};
const policyDigest = `sha256:${createHash("sha256").update("Reviewed Sprint 3 synthetic widget fixture only").digest("hex")}`;
const source = readFileSync(
  new URL("./eligible-swagger.consumer.ts.txt", import.meta.url),
  "utf8",
);

function unwrap(result) {
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  return result.value;
}

function authority(input) {
  const { inputDigest } = unwrap(planGeneration(input));
  assert.deepEqual(
    Object.keys(input.ir.endpoints).sort(),
    Object.keys(routes).sort(),
  );
  const admissions = new Map(
    Object.entries(routes).map(([id, expected]) => {
      const endpoint = input.ir.endpoints[id];
      const source = input.ir.sources[endpoint.source.resourceId];
      assert(
        !Object.keys(source.operations).some((id) =>
          id.includes("/internal/audit"),
        ),
      );
      const operation = source.operations[endpoint.source.operationId];
      assert.equal(operation.method, expected.method);
      assert.equal(operation.path, expected.path);
      assert.deepEqual(operation.security, []);
      assert.deepEqual(endpoint.query, expected.query);
      assert.deepEqual(
        endpoint.success.map(({ status }) => status),
        [expected.status],
      );
      assert.deepEqual(endpoint.success[0].headers, {});
      const operationDigest = directOperationDigest(input.ir, endpoint);
      assert.match(operationDigest, /^sha256:[a-f0-9]{64}$/u);
      // Fixture-only authority for the exact routes above, not inferred runtime
      // admission. The same-package adapter checks the fixture's explicit root.
      return [
        id,
        {
          access: "public-direct",
          inputDigest,
          operationDigest,
          policyDigest,
          policyRef: endpoint.policyRef,
          source: {
            ...endpoint.source,
            method: expected.method,
            path: expected.path,
            swaggerBasePath: "/",
          },
          mandatoryChecks:
            expected.status === "204" ? "input" : "input-and-json-data",
        },
      ];
    }),
  );
  return { policyDigest, admissions };
}

export function verifyEligible(input, repeated) {
  const proof = authority(input);
  const artifacts = unwrap(generateQueryHelpers(input, selections, proof));
  assert.deepEqual(
    artifacts,
    unwrap(
      generateQueryHelpers(
        repeated,
        selections.toReversed(),
        authority(repeated),
      ),
    ),
  );
  const refused = generateQueryHelpers(input, selections, {
    ...proof,
    admissions: new Map(),
  });
  assert(!refused.ok && !Object.hasOwn(refused, "value"));
  const root = input.generatedRoot;
  for (const [path, kind] of [
    ["index.ts", "barrel"],
    ["query-scope.ts", "query-scope"],
    ["widgets/index.ts", "barrel"],
    ["widgets/types.ts", "types"],
    ["widgets/service.ts", "service"],
    ["widgets/schemas.ts", "schemas"],
    ["widgets/queries.ts", "queries"],
    ["widgets/mutations.ts", "mutations"],
  ]) {
    assert.equal(
      artifacts.find((x) => x.path === `${root}/${path}`)?.kind,
      kind,
    );
  }
  assert.equal(artifacts.length, 8);
  for (const { content, digest } of artifacts) {
    assert.doesNotMatch(content, /\b(?:Audit|bindAudit)\b/u);
    assert.equal(
      digest,
      `sha256:${createHash("sha256").update(content, "utf8").digest("hex")}`,
    );
  }
  // Both importer processes supply actual generated artifact bytes to a
  // strict compiled consumer, using only injected Fetch and the pinned graph.
  runQueryConsumer(artifacts, { source, denyNetwork: true });
  const second = unwrap(
    generateQueryHelpers(repeated, selections, authority(repeated)),
  );
  runQueryConsumer(second, { source, denyNetwork: true });
  return artifacts.map(({ path, content, digest }) => ({
    path,
    content,
    digest,
  }));
}
