import { expect, it } from "vitest";
import { parseBaselineLock } from "../../src/sync/baseline-lock.js";
import { compareSync } from "../../src/sync/diff.js";
import { artifactEdges, reverseImpact } from "../../src/sync/diff-impact.js";
import { verifySnapshot } from "../../src/sync/snapshot.js";
import {
  audit,
  auditRead,
  branch,
  bytes,
  changeText,
  fixture,
  hash,
  lockFixture,
  operation,
  path,
  read,
  recursiveCandidate,
  resource,
  state,
  tree,
} from "./diff-fixture.mjs";

const ready = ({ snapshot, ...rest }) => {
  const result = verifySnapshot(resource, bytes(snapshot));
  return result.ok
    ? {
        ok: true,
        value: { snapshots: { [resource]: result.value }, ...rest },
        diagnostics: [],
      }
    : result;
};
const compare = (old, next) => compareSync(ready(old), ready(next));
const file = (result, key) =>
  result.artifacts.find((entry) => entry.path === path(key));
const changed = (result) =>
  result.artifacts
    .filter(({ bytesChanged }) => bytesChanged)
    .map(({ path }) => path);
const keys = (...paths) => paths.map(path);
const recursivePaths = keys(
  "catalog/index",
  "catalog/types",
  "index",
  "library/index",
  "library/types",
  "shared/types",
);

it.each([fixture, recursiveCandidate])(
  "admits independently pinned fixture bytes and selected closures",
  (factory) => {
    const value = factory();
    const lockText = bytes(lockFixture(value));
    const lock = parseBaselineLock(lockText.toString());
    expect(lock.ok, JSON.stringify(lock.diagnostics)).toBe(true);
    expect(lock.value.digest).toBe(hash(lockText));
    const verified = verifySnapshot(
      resource,
      bytes(value.snapshot),
      lock.value.lock.resources[resource],
    );
    expect(verified.ok, JSON.stringify(verified.diagnostics)).toBe(true);
    expect(verified.value.endpointPins).toEqual(lock.value.lock.endpoints);
    expect(verified.value.selectedIR.schemas).not.toHaveProperty([audit]);
  },
);

it("finds opposite directional answers through the same mutually recursive schema pair", () => {
  const result = compare(fixture(), recursiveCandidate());
  expect(result.classification).toBe("breaking");
  expect(
    result.changes
      .filter(({ kind }) => kind === "request" || kind === "response")
      .map(({ boundary, kind, severity }) => [boundary, kind, severity])
      .sort(),
  ).toEqual([
    ["exposed", "request", "compatible"],
    ["exposed", "response", "breaking"],
    ["source", "request", "compatible"],
    ["source", "response", "breaking"],
  ]);
  expect(result.impactedEndpoints).toEqual(["catalog.read", "library.save"]);
  expect(result.impactedArtifacts).toEqual(recursivePaths);
  expect(changed(result)).toEqual(keys("shared/types"));
  expect(file(result, "index")).toMatchObject({
    bytesChanged: false,
    ownershipChanged: false,
  });
  expect(JSON.stringify(result)).not.toMatch(/draft|live|\/trees/u);
});

it("keeps inverse request rejection and response inclusion (still needs review) distinct", () => {
  const result = compare(recursiveCandidate(), fixture());
  expect(result.changes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        boundary: "exposed",
        kind: "request",
        severity: "breaking",
      }),
      expect.objectContaining({
        boundary: "exposed",
        kind: "response",
        severity: "review-required",
      }),
    ]),
  );
});

it("sees metadata and independent catalog-only additions without generation impact", () => {
  const old = fixture();
  const next = fixture();
  next.snapshot.source.operations[read].tags = ["trees"];
  expect(compare(old, next)).toMatchObject({
    classification: "metadata-only",
    impactedEndpoints: [],
    impactedArtifacts: [],
  });
  const added = operation("GET", "/archive", undefined, audit);
  next.snapshot.source.operations[added.id] = added;
  expect(compare(old, next)).toMatchObject({
    classification: "compatible",
    impactedEndpoints: [],
    impactedArtifacts: [],
  });
});

it("reports source-only runtime drift without leaking literals or touching selected artifacts", () => {
  const next = fixture();
  next.snapshot.schemas[audit].enum.push("private-value");
  const result = compare(fixture(), next);
  expect(result).toMatchObject({
    classification: "breaking",
    impactedEndpoints: [],
    impactedArtifacts: [],
  });
  expect(result.changes.every(({ boundary }) => boundary === "source")).toBe(
    true,
  );
  expect(JSON.stringify(result)).not.toContain("private-value");
  expect(changed(result)).toEqual([]);
});

it("fails closed on a missing referenced field or unsupported selected projection", () => {
  const missing = fixture();
  delete missing.snapshot.schemas[state];
  const unsupported = fixture();
  unsupported.snapshot.endpoints["catalog.read"].responseMapping = {
    data: "/missing-payload",
  };
  const rejected = { classification: "invalid", usablePlan: false };
  expect(compare(fixture(), missing)).toEqual(rejected);
  expect(compare(fixture(), unsupported)).toEqual(rejected);
  const blocked = fixture();
  blocked.snapshot.blockedOperations = [read];
  expect(compare(fixture(), blocked)).toEqual(rejected);
});

it("requires review for changed validated constraints and unexplained raw-only drift", () => {
  const old = fixture();
  const constraints = fixture();
  constraints.snapshot.schemas[state].constraints = { pattern: "^d" };
  expect(compare(old, constraints)).toMatchObject({
    classification: "review-required",
  });
  const raw = fixture();
  raw.snapshot.source.documentDigest = hash("different raw");
  expect(compare(old, raw)).toMatchObject({
    classification: "review-required",
    changes: [expect.objectContaining({ kind: "unexplained-raw-drift" })],
  });
});

it("keeps removed exports and old/new reverse impact, including an ownership-only row", () => {
  const old = fixture();
  const next = recursiveCandidate();
  const catalogBarrel = next.artifacts.find(
    (entry) => entry.path === path("catalog/index"),
  );
  catalogBarrel.dependencies = [];
  changeText(next, "catalog/index", () => "export {};\n");
  const widgetsBarrel = next.artifacts.find(
    (entry) => entry.path === path("widgets/index"),
  );
  widgetsBarrel.dependencies.push(path("shared/types"));
  changeText(
    next,
    "widgets/index",
    (text) => `${text}import type {} from "../shared/types.js";\n`,
  );
  const root = next.artifacts.find((entry) => entry.path === path("index"));
  root.owners = [["domain", "library"]];
  const result = compare(old, next);
  expect(result.classification).toBe("breaking");
  expect(
    result.changes.filter(({ kind }) => kind === "export-removed"),
  ).toHaveLength(2);
  expect(result.impactedArtifacts).toEqual([
    ...recursivePaths,
    path("widgets/index"),
  ]);
  expect(changed(result)).toEqual(
    keys("catalog/index", "shared/types", "widgets/index"),
  );
  expect(file(result, "index")).toMatchObject({
    bytesChanged: false,
    ownershipChanged: true,
    oldDigest: root.digest,
    nextDigest: root.digest,
  });
  expect(file(result, "widgets/types")).toMatchObject({ bytesChanged: false });
});

it("rejects missing dependency evidence and is deterministic under inventory reordering", () => {
  const old = fixture();
  const next = recursiveCandidate();
  const initial = compare(old, next);
  next.artifacts.reverse();
  for (const entry of next.artifacts) entry.dependencies.reverse();
  next.snapshot.source.operations = Object.fromEntries(
    Object.entries(next.snapshot.source.operations).reverse(),
  );
  expect(compare(old, next)).toEqual(initial);
  next.artifacts.find(
    (entry) => entry.path === path("library/types"),
  ).dependencies = [path("missing")];
  expect(compare(old, next)).toEqual({
    classification: "invalid",
    usablePlan: false,
  });
});

it("does not use a recursive enum difference as a witness in an uninhabited required cycle", () => {
  const old = fixture();
  const next = fixture();
  for (const value of [old, next]) {
    const [tree] = Object.keys(value.snapshot.schemas);
    value.snapshot.schemas[tree].required = ["branch", "state"];
    expect(value.snapshot.schemas[branch].required).toEqual(["node"]);
  }
  next.snapshot.schemas[state].enum.push("live");
  expect(compare(old, next).classification).toBe("review-required");
  expect(old.snapshot.source.operations[auditRead]).toBeDefined();
});

it("matches C's sorted union across unchanged, added, removed and replaced paths", () => {
  const old = fixture();
  const next = fixture();
  const kept = keys("shared/types", "widgets/index", "widgets/types");
  for (const value of [old, next]) {
    value.artifacts = value.artifacts.filter(({ path }) => kept.includes(path));
  }
  const extra = (key) => ({
    path: path(key),
    kind: "types",
    owners: [["endpoint", "widgets.read"]],
    dependencies: [],
    content: "export {};\n",
    digest: hash("export {};\n"),
  });
  old.artifacts.push(extra("widgets/obsolete"));
  next.artifacts.push(extra("widgets/new"));
  changeText(next, "widgets/types", (text) => `${text}// synthetic revision\n`);
  next.artifacts.find(
    ({ path: file }) => file === path("shared/types"),
  ).owners = [["schema", branch]];
  const result = compare(old, next);
  expect(
    result.artifacts.filter((entry) => entry.path !== path("widgets/index")),
  ).toMatchObject([
    { path: path("shared/types"), bytesChanged: false, ownershipChanged: true },
    {
      path: path("widgets/new"),
      oldDigest: null,
      nextDigest: hash("export {};\n"),
      bytesChanged: true,
    },
    {
      path: path("widgets/obsolete"),
      oldDigest: hash("export {};\n"),
      nextDigest: null,
      bytesChanged: true,
    },
    { path: path("widgets/types"), bytesChanged: true },
  ]);
  const shared = file(result, "shared/types");
  expect(shared.oldDigest).toBe(shared.nextDigest);
  expect(shared.oldDigest).toBe(old.artifacts[0].digest);
});

it("walks the old and new reverse dependency graphs without crossing sides", () => {
  const old = fixture();
  const next = fixture();
  next.artifacts.find(
    (entry) => entry.path === path("catalog/types"),
  ).dependencies = [];
  next.artifacts.find(
    (entry) => entry.path === path("widgets/types"),
  ).dependencies = [path("shared/types")];
  function dependencies(value) {
    const graph = new Map();
    artifactEdges(graph, value.artifacts);
    return [
      ...reverseImpact(graph, [["artifact", path("shared/types")]]).artifacts,
    ].sort();
  }
  expect(dependencies(old)).toEqual(recursivePaths);
  expect(dependencies(next)).toEqual(
    keys(
      "index",
      "library/index",
      "library/types",
      "shared/types",
      "widgets/index",
      "widgets/types",
    ),
  );
});

it.each([
  ["path", { method: "GET", path: "/next" }],
  ["method", { method: "POST", path: "/old" }],
])(
  "classifies a stable proxy endpoint with a changed %s as breaking",
  (_field, route) => {
    const old = fixture(),
      next = fixture();
    old.snapshot.endpoints["catalog.read"].execution = {
      mode: "proxy",
      method: "GET",
      path: "/old",
    };
    next.snapshot.endpoints["catalog.read"].execution = {
      mode: "proxy",
      ...route,
    };
    expect(compare(old, next)).toMatchObject({
      classification: "breaking",
      changes: [
        expect.objectContaining({
          kind: "endpoint-contract",
          severity: "breaking",
        }),
      ],
    });
    expect(compare(fixture(), next).classification).toBe("review-required");
  },
);

it("proves changed recursive requiredness in each direction when finite witnesses exist", () => {
  const required = fixture(),
    optional = fixture();
  optional.snapshot.schemas[tree].required = [];
  for (const [old, next, breakingKind, otherKind, otherSeverity] of [
    [required, optional, "response", "request", "compatible"],
    [optional, required, "request", "response", "review-required"],
  ]) {
    const result = compare(old, next);
    expect(result.classification).toBe("breaking");
    for (const boundary of ["source", "exposed"])
      expect(result.changes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            boundary,
            kind: breakingKind,
            severity: "breaking",
          }),
          expect.objectContaining({
            boundary,
            kind: otherKind,
            severity: otherSeverity,
          }),
        ]),
      );
  }
});
