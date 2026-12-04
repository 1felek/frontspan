import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { test } from "vitest";
import { generateQueryHelpers } from "../../src/query/index.js";
import { serviceFixtures } from "../services/fixtures.js";
import { runQueryConsumer } from "./stage-consumer.mjs";

const controls = JSON.parse(
  readFileSync(new URL("./controls.json", import.meta.url), "utf8"),
);
const {
  readEndpointId: read,
  jsonMutationEndpointId: create,
  emptyMutationEndpointId: archive,
  keySafeFields,
} = controls.binding;
const selections = [
  { endpointId: read, keySafeParameters: keySafeFields },
  { endpointId: create },
  { endpointId: archive },
];

function queryFixture() {
  const fixture = serviceFixtures();
  // Constraints are outside the supported Zod slice. Drop them only on this
  // synthetic copy; the fixture's admission evidence must be refreshed below.
  for (const schema of Object.values(fixture.schemas))
    delete schema.constraints;
  fixture.endpoints[create].query.invalidates = [
    controls.invalidation.explicitQueryTarget,
  ];
  return fixture;
}

function unwrap(outcome) {
  assert.equal(outcome.ok, true, JSON.stringify(outcome.diagnostics));
  return outcome.value;
}

test("finalized query helpers compile and execute through QueryClient and HTTP", () => {
  const fixture = queryFixture();
  const authority = fixture.effectiveFor();
  const artifacts = unwrap(
    generateQueryHelpers(fixture.input, selections, authority),
  );
  assert.deepEqual(
    unwrap(
      generateQueryHelpers(fixture.input, selections.toReversed(), authority),
    ),
    artifacts,
  );
  const { generatedRoot } = fixture.input;
  for (const [file, kind] of [
    ["types", "types"],
    ["service", "service"],
    ["schemas", "schemas"],
    ["queries", "queries"],
    ["mutations", "mutations"],
  ]) {
    assert.equal(
      artifacts.find(
        ({ path }) => path === `${generatedRoot}/widgets/${file}.ts`,
      )?.kind,
      kind,
    );
  }
  for (const { content, digest, path } of artifacts) {
    assert.equal(
      digest,
      `sha256:${createHash("sha256").update(content).digest("hex")}`,
      path,
    );
  }
  runQueryConsumer(artifacts);
}, 50_000);

test("only explicitly selected endpoints get helpers", () => {
  const fixture = queryFixture();
  const artifacts = unwrap(
    generateQueryHelpers(
      fixture.input,
      [selections[0]],
      fixture.effectiveFor(),
    ),
  );
  assert(artifacts.some(({ kind }) => kind === "queries"));
  assert(!artifacts.some(({ kind }) => kind === "mutations"));
});

const terminal = {
  "unselected target": () => selections.slice(1),
  "non-query target": (fixture) => {
    fixture.endpoints[create].query.invalidates = [archive];
    return selections;
  },
  "service-only target": (fixture) => {
    fixture.endpoints[read].query = { kind: "none" };
    return selections;
  },
  "missing mandatory validator": (fixture) => {
    const schema = Object.values(fixture.schemas).find(
      ({ origin }) => origin.pointer === "/widgets/name",
    );
    assert(schema);
    schema.constraints = { minLength: 2 };
    return selections;
  },
  "confidential key field without approved safe representation": () => [
    {
      endpointId: read,
      keySafeParameters: keySafeFields.filter(
        (field) => field !== "query.zone",
      ),
    },
    ...selections.slice(1),
  ],
};

test.each(controls.invalidation.terminalPlanning)(
  "rejects planning: %s",
  (name) => {
    const fixture = queryFixture();
    const selected = terminal[name](fixture);
    const outcome = generateQueryHelpers(
      fixture.input,
      selected,
      fixture.effectiveFor(),
    );
    assert.equal(outcome.ok, false);
    assert.equal("value" in outcome, false);
    assert(outcome.diagnostics.some(({ severity }) => severity === "error"));
  },
);
