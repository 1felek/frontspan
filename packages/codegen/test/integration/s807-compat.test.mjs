import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { describe, expect, test } from "vitest";
import { verify } from "../../../../scripts/oas30-replay-codec.mjs";
import { comparePair } from "../../../../scripts/oas30-replay.mjs";
import { endpointEdges, schemaEdges } from "../../src/plan/graph.ts";
import { observePublicSurface } from "../../src/sync/public-surface.ts";
import { side } from "./s807-fixture.mjs";

const cases = {
  base: "metadata-only",
  tag: "metadata-only",
  optional: "compatible",
  required: "breaking",
  wide: "breaking",
  raw: "review-required",
  combined: "breaking",
};
const root = "src/generated/";
const barrel = root + "index.ts";
const catalog = root + "catalog/types.ts";
const shared = root + "shared/types.ts";
const catalogFiles = [root + "catalog/index.ts", catalog, barrel];
const consumerFiles = [
  ...catalogFiles,
  root + "orders/index.ts",
  root + "orders/types.ts",
];
const files = [...consumerFiles, root + "shared/index.ts", shared];
const ids = ["catalog.detail", "orders.detail"];
const query = (kind) => ["optional", "required", "combined"].includes(kind);
const widened = (kind) => kind === "wide" || kind === "combined";
const schema = (pointer) => JSON.stringify(["inventory", "root", pointer]);
const item = "/components/schemas/Item";

function checkClosure(ir, kind, version) {
  expect(Object.keys(ir.endpoints).sort()).toEqual(ids);
  expect(Object.keys(ir.sources)).toEqual(["inventory"]);
  const source = ir.sources.inventory;
  expect(source.version).toBe(version);
  const operations = [];
  const union = new Set();
  for (const id of ids) {
    const domain = id.split(".")[0];
    const operationId = JSON.stringify([
      "inventory",
      "GET",
      `/${domain}/items/{itemId}`,
    ]);
    operations.push(operationId);
    const endpoint = ir.endpoints[id];
    expect(endpoint.source).toMatchObject({
      resourceId: "inventory",
      operationId,
    });
    const at = `/paths/~1${domain}~1items~1{itemId}/get`;
    const params = [schema(at + "/parameters/0/schema")];
    if (domain === "catalog" && query(kind))
      params.push(schema(at + "/parameters/1/schema"));
    const response = schema(
      at + "/responses/200/content/application~1json/schema",
    );
    for (const contract of [endpoint, source.operations[operationId]]) {
      expect(contract.parameters.map((p) => p.schema)).toEqual(params);
      expect(contract.parameters[0]).toMatchObject({
        in: "path",
        name: "itemId",
        required: true,
        style: "simple",
        explode: false,
        allowReserved: false,
      });
      if (params.length === 2)
        expect(contract.parameters[1]).toMatchObject({
          in: "query",
          name: "locale",
          required: kind === "required",
          style: "form",
          explode: true,
          allowReserved: false,
        });
    }
    expect(endpointEdges(endpoint)).toEqual([...params, response].sort());
    expect(ir.schemas[response].ref).toBe(schema(item));
    const expected = [
      ...params,
      response,
      schema(item),
      schema(item + "/properties/id"),
      schema(item + "/properties/state"),
    ];
    const seen = new Set();
    const pending = endpointEdges(endpoint);
    while (pending.length) {
      const key = pending.pop();
      if (seen.has(key)) continue;
      seen.add(key);
      pending.push(...schemaEdges(ir.schemas[key]));
    }
    expect([...seen].sort()).toEqual(expected.sort());
    for (const key of expected) union.add(key);
  }
  expect(Object.keys(source.operations).sort()).toEqual(operations);
  expect(Object.keys(ir.schemas).sort()).toEqual([...union].sort());
  expect(ir.schemas[schema(item + "/properties/state")].enum).toEqual(
    widened(kind) ? ["active", "paused", "archived"] : ["active", "paused"],
  );
}

function checkSurface(before, after, kind) {
  const left = observePublicSurface(before);
  const right = observePublicSurface(after);
  const expected = [];
  const changed = [];
  for (const [domain, names] of Object.entries({
    catalog: ["CatalogItemInput", "CatalogItemData"],
    orders: ["OrdersItemInput", "OrdersItemData"],
    shared: ["Item"],
  })) {
    expected.push(JSON.stringify([barrel, domain]));
    for (const name of names) {
      const keys = [
        JSON.stringify([root + domain + "/index.ts", name]),
        JSON.stringify([barrel, domain + "." + name]),
      ];
      expected.push(...keys);
      if (widened(kind) || (query(kind) && domain === "catalog"))
        changed.push(...keys);
    }
  }
  expect([...left.keys()].sort()).toEqual(expected.sort());
  expect([...right.keys()].sort()).toEqual(expected);
  expect(
    expected.filter(
      (key) => left.get(key).signatureDigest !== right.get(key).signatureDigest,
    ),
  ).toEqual(changed.sort());
}

function checkResult(result, kind, before, after) {
  const { classification, changes, artifacts } = result;
  expect(classification).toBe(cases[kind]);
  const endpoints =
    widened(kind) || kind === "raw" ? ids : query(kind) ? [ids[0]] : [];
  const paths = widened(kind)
    ? files
    : kind === "raw"
      ? consumerFiles
      : query(kind)
        ? catalogFiles
        : [];
  expect(result.impactedEndpoints).toEqual(endpoints);
  expect(result.impactedArtifacts).toEqual(paths);
  for (const impact of [result.oldImpact, result.newImpact]) {
    expect(impact.endpoints).toEqual(endpoints);
    expect(impact.artifacts).toEqual(paths);
  }
  const changed = [
    ...(query(kind) ? [catalog] : []),
    ...(widened(kind) ? [shared] : []),
  ];
  expect(artifacts.map((d) => d.path)).toEqual(files);
  expect(artifacts.filter((d) => d.bytesChanged).map((d) => d.path)).toEqual(
    changed,
  );
  for (const delta of artifacts) {
    const oldFile = before.find((f) => f.path === delta.path);
    const newFile = after.find((f) => f.path === delta.path);
    expect(delta).toMatchObject({
      oldDigest: oldFile.digest,
      nextDigest: newFile.digest,
      ownershipChanged: false,
      structureChanged: false,
    });
    expect(oldFile.content !== newFile.content).toBe(
      changed.includes(delta.path),
    );
  }
  checkSurface(before, after, kind);
  const order = changes.map((c) => c.id);
  expect(order).toEqual([...new Set(order)].sort());
  if (kind === "base") expect(changes).toEqual([]);
  else if (kind === "tag" || kind === "raw") {
    expect(changes).toEqual([
      expect.objectContaining({
        boundary: "source",
        kind: kind === "tag" ? "operation-metadata" : "unexplained-raw-drift",
        severity: classification,
      }),
    ]);
  } else {
    for (const boundary of ["source", "exposed"]) {
      const findings = changes.filter((c) => c.boundary === boundary);
      if (widened(kind))
        expect(
          findings.filter(
            (c) => c.kind === "response" && c.severity === "breaking",
          ),
        ).toHaveLength(2);
      if (query(kind) && kind !== "combined")
        expect(findings.some((c) => c.severity === classification)).toBe(true);
    }
  }
}

async function replay(role, kind, version, format) {
  const evidence = await side(role, kind, version, format);
  const { selectedIR, artifacts } = await verify(
    role,
    evidence.bytes,
    evidence.pins,
  );
  checkClosure(selectedIR, kind, version);
  return { evidence, selectedIR, artifacts };
}

async function matrix(version, format) {
  const old = await replay("baseline", "base", version, format);
  const results = {};
  for (const kind of Object.keys(cases)) {
    const next = await replay("candidate", kind, version, format);
    const result = await comparePair(
      old.evidence,
      next.evidence,
      version,
      format,
      kind,
    );
    checkResult(result, kind, old.artifacts, next.artifacts);
    const raw = next.selectedIR.sources.inventory.documentDigest;
    expect(raw === old.selectedIR.sources.inventory.documentDigest).toBe(
      kind === "base",
    );
    if (kind === "base")
      expect(next.evidence.bytes).toEqual(old.evidence.bytes);
    else expect(next.evidence.bytes).not.toEqual(old.evidence.bytes);
    if (!query(kind))
      expect(next.selectedIR.endpoints).toEqual(old.selectedIR.endpoints);
    else
      expect(next.selectedIR.endpoints[ids[1]]).toEqual(
        old.selectedIR.endpoints[ids[1]],
      );
    if (!query(kind) && !widened(kind)) {
      expect(next.artifacts).toEqual(old.artifacts);
      expect(next.selectedIR.schemas).toEqual(old.selectedIR.schemas);
    }
    results[kind] = { ...next, result };
  }
  return { old, results };
}

describe.runIf(process.platform === "darwin")("S8-07 inventory replay", () => {
  test.each(["3.0.0", "3.0.1", "3.0.2", "3.0.3", "3.0.4"])(
    "%s same-patch JSON and YAML",
    async (version) => {
      const json = await matrix(version, "json");
      const yaml = await matrix(version, "yaml");
      for (const kind of Object.keys(cases)) {
        const left = json.results[kind];
        const right = yaml.results[kind];
        expect(left.selectedIR.sources.inventory.documentDigest).not.toBe(
          right.selectedIR.sources.inventory.documentDigest,
        );
        expect(left.evidence.bytes).not.toEqual(right.evidence.bytes);
        expect(left.artifacts).toStrictEqual(right.artifacts);
        expect(left.result).toStrictEqual(right.result);
      }
    },
    60000,
  );

  test("refuses missing, swapped, substituted and mixed-scope evidence without a partial result", async () => {
    const a = await side("baseline", "base");
    const b = await side("candidate", "optional");
    const other = await side("candidate", "required");
    const mixed = await side("candidate", "optional", "3.0.4");
    const invalid = { classification: "invalid", usablePlan: false };
    const compare = (left, right) =>
      comparePair(left, right, "3.0.3", "json", "optional");
    expect(compare(a, b).classification).toBe("compatible");
    for (const [left, right] of [
      [undefined, b],
      [a, undefined],
      [b, a],
      [a, other],
      [a, mixed],
      [a, { bytes: b.bytes }],
      [a, { ...b, bytes: other.bytes }],
      [a, { ...b, pins: other.pins }],
      [a, { ...b, selectedIR: {} }],
      [a, { ...b, proof: {} }],
      [a, { ...b, bytes: new Uint8Array(262145) }],
    ])
      expect(compare(left, right)).toStrictEqual(invalid);
    let called = false;
    expect(
      compare(a, {
        bytes: b.bytes,
        get pins() {
          called = true;
          return b.pins;
        },
      }),
    ).toStrictEqual(invalid);
    expect(called).toBe(false);
  });

  test("fresh process replay evidence", async () => {
    const data = await matrix("3.0.3", "json");
    const digest = createHash("sha256")
      .update(JSON.stringify(data))
      .digest("hex");
    if (process.env.FRONTSPAN_S807_CHILD === "1") {
      process.stdout.write("S807_EVIDENCE " + digest + "\n");
      return;
    }
    const require = createRequire(import.meta.url);
    const bin = join(
      dirname(require.resolve("vitest/package.json")),
      "vitest.mjs",
    );
    const run = spawnSync(
      process.execPath,
      [
        bin,
        "run",
        "--no-cache",
        "test/integration/s807-compat.test.mjs",
        "-t",
        "fresh process replay evidence",
      ],
      {
        cwd: fileURLToPath(new URL("../../", import.meta.url)),
        env: {
          CI: "true",
          NODE_DISABLE_COMPILE_CACHE: "1",
          NO_COLOR: "1",
          FRONTSPAN_S807_CHILD: "1",
        },
        timeout: 30000,
        encoding: "utf8",
      },
    );
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(run.stdout).toContain("S807_EVIDENCE " + digest);
  }, 60000);
});
