import { describe, expect, test } from "vitest";
import type { Outcome } from "../../src/internal/contracts.js";
import { planDirectServices } from "../../src/plan/index.js";
import { generateDirectServices } from "../../src/services/generate.js";
import { renderDirectServices } from "../../src/services/index.js";
import { serviceFixtures } from "./fixtures.js";

type Fixture = ReturnType<typeof serviceFixtures>;
const read = "widgets.readWidget";
const create = "widgets.createWidget";
const archive = "widgets.archiveWidget";
const servicePath = "src/generated/widgets/service.ts";

function emit(f: Fixture) {
  return generateDirectServices(f.input, f.endpointIds, f.authority);
}

function rejected(result: Outcome<unknown>, code = "GEN_SERVICE_UNSUPPORTED") {
  expect(result.ok).toBe(false);
  expect(result).not.toHaveProperty("value");
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({ code, phase: "generate", severity: "error" }),
  );
}

function unwrap<T>(result: Outcome<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result.value;
}

const source = (f: Fixture, id: string) =>
  f.operations[f.endpoints[id]!.source.operationId]!;

describe("public-direct service generation", () => {
  test("finalizes the selected GET, POST, and POST 204 through the shared plan and barrels", () => {
    const f = serviceFixtures();
    const artifacts = unwrap(emit(f));
    expect(artifacts.map(({ path }) => path)).toEqual([
      "src/generated/index.ts",
      "src/generated/widgets/index.ts",
      servicePath,
      "src/generated/widgets/types.ts",
    ]);
    const [rootBarrel, domainBarrel, service] = artifacts;
    expect(rootBarrel?.content).toContain(
      'export * as widgets from "./widgets/index.js"',
    );
    expect(domainBarrel?.content).toContain('from "./service.js"');
    expect(domainBarrel?.content).toContain('from "./types.js"');
    expect(service).toMatchObject({
      kind: "service",
      digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
      dependencies: ["src/generated/widgets/types.ts"],
    });
    expect(service?.content).toContain('from "@frontspan/http"');
    expect(service?.content).toContain(
      'import type * as FrontspanTypes0 from "./types.js"',
    );
    expect(service?.content).toContain('path: "/widgets/{id}"');
    expect(service?.content).toContain('query: ["limit", "zone"]');
    expect(service?.content).toContain(
      'success: { kind: "json", status: 201, checkData: binding.checkData }',
    );
    expect(service?.content).toContain(
      'success: { kind: "empty", status: 204 }',
    );
    expect(service?.content).not.toMatch(
      /https?:|globalThis\.fetch\s*\(|fetchImpl\s*\(/u,
    );
    expect(unwrap(emit(f))).toEqual(artifacts);
    expect(
      unwrap(
        generateDirectServices(f.input, f.endpointIds.toReversed(), {
          ...f.authority,
          admissions: new Map([...f.admissions].reverse()),
        }),
      ),
    ).toEqual(artifacts);
  });

  test("omits untargeted binders and leaves type-only generation intact", () => {
    const f = serviceFixtures();
    const artifacts = unwrap(
      generateDirectServices(f.input, [read], f.authority),
    );
    for (const path of [servicePath, "src/generated/widgets/index.ts"]) {
      const content = artifacts.find((entry) => entry.path === path)?.content;
      expect(content).toContain("bindReadWidget");
      expect(content).not.toMatch(/bindCreateWidget|bindArchiveWidget/u);
    }
    const noServices = unwrap(
      generateDirectServices(f.input, [], {
        ...f.authority,
        admissions: new Map(),
      }),
    );
    expect(noServices.map(({ path }) => path)).toEqual([
      "src/generated/index.ts",
      "src/generated/widgets/index.ts",
      "src/generated/widgets/types.ts",
    ]);
    expect(noServices[1]?.content).not.toContain("service.js");
  });

  test("stale upstream document evidence fails even when the type plan is unchanged", () => {
    const f = serviceFixtures();
    for (const source of Object.values(f.input.ir.sources))
      source.documentDigest = `sha256:${"1".repeat(64)}`;
    rejected(emit(f));
  });

  test("rejects stale effective-policy proof even when no IR digest changed", () => {
    const f = serviceFixtures();
    const revised = {
      ...f.authority,
      policyDigest: `sha256:${"d".repeat(64)}`,
    };
    rejected(generateDirectServices(f.input, f.endpointIds, revised));
  });

  test("requires explicit admission for a root Swagger base path", () => {
    const f = serviceFixtures();
    const proof = f.admissions.get(read)!;
    for (const missingOrNonRoot of [undefined, "/upstream/api"]) {
      f.admissions.set(read, {
        ...proof,
        source: { ...proof.source, swaggerBasePath: missingOrNonRoot as "/" },
      });
      rejected(emit(f));
    }
  });

  test.each<[string, (f: Fixture) => void]>([
    [
      "missing trusted validation/policy admission",
      (f) => {
        f.admissions.delete(read);
      },
    ],
    [
      "missing JSON data validation",
      (f) => {
        f.admissions.set(read, {
          ...f.admissions.get(read)!,
          mandatoryChecks: "input",
        });
      },
    ],
    [
      "different effective policy",
      (f) => {
        f.admissions.set(read, {
          ...f.admissions.get(read)!,
          policyRef: "other-policy",
        });
      },
    ],
    [
      "stale plan evidence",
      (f) => {
        f.admissions.set(read, {
          ...f.admissions.get(read)!,
          inputDigest: "stale",
        });
      },
    ],
    [
      "stale source evidence",
      (f) => {
        source(f, read).path = "/other/{id}";
      },
    ],
    [
      "path that is not a whole segment template",
      (f) => {
        const path = "/widgets/{id}.json";
        source(f, read).path = path;
        const prior = f.admissions.get(read)!;
        f.admissions.set(read, { ...prior, source: { ...prior.source, path } });
      },
    ],
    [
      "upstream authentication",
      (f) => {
        source(f, read).security = [{ secret: [] }];
      },
    ],
    [
      "unsafe raw upstream origin",
      (f) => {
        const path = "https://unapproved.invalid/widgets/{id}";
        source(f, read).path = path;
        const prior = f.admissions.get(read)!;
        f.admissions.set(read, { ...prior, source: { ...prior.source, path } });
      },
    ],
  ])("returns no artifacts for %s", (_, change) => {
    const f = serviceFixtures();
    change(f);
    const result = emit(f);
    rejected(result);
    expect(JSON.stringify(result.diagnostics)).not.toContain(
      "unapproved.invalid",
    );
  });

  test.each<[string, (f: Fixture) => void]>([
    [
      "non-scalar query",
      (f) => {
        f.schemas[f.endpoints[read]!.parameters[0]!.schema]!.types = ["array"];
      },
    ],
    [
      'nullable string query with ambiguous "null" encoding',
      (f) => {
        f.schemas[f.endpoints[read]!.parameters[0]!.schema]!.types = [
          "string",
          "null",
        ];
      },
    ],
    [
      "int64 precision",
      (f) => {
        f.schemas[f.endpoints[read]!.parameters[2]!.schema]!.format = "int64";
      },
    ],
    [
      "additional upstream exact success",
      (f) => {
        source(f, read).responses = [
          ...source(f, read).responses,
          { status: "202", headers: {}, media: [] },
        ];
      },
    ],
    [
      "additional upstream success range",
      (f) => {
        source(f, read).responses = [
          ...source(f, read).responses,
          { status: "2XX", headers: {}, media: [] },
        ];
      },
    ],
    [
      "non-form query",
      (f) => {
        f.endpoints[read]!.parameters[0]!.style = "deepObject";
      },
    ],
    [
      "declared header input",
      (f) => {
        f.endpoints[read]!.parameters[0]!.in = "header";
      },
    ],
    [
      "nonidentity query mapping",
      (f) => {
        const [zone, ...rest] = f.endpoints[read]!.parameters;
        f.endpoints[read]!.parameters = [{ ...zone!, name: "region" }, ...rest];
      },
    ],
    [
      "nonidentity result mapping",
      (f) => {
        f.endpoints[read]!.responseMapping = { data: "/private" };
      },
    ],
    [
      "proxy endpoint",
      (f) => {
        f.endpoints[read]!.execution = {
          mode: "proxy",
          method: "GET",
          path: "/proxy",
        };
      },
    ],
    [
      "optional POST body",
      (f) => {
        f.endpoints[create]!.request!.required = false;
      },
    ],
    [
      "unsupported JSON suffix media",
      (f) => {
        const response = f.endpoints[read]!.success[0]!;
        f.endpoints[read]!.success = [
          {
            ...response,
            media: [
              { ...response.media[0]!, contentType: "application/custom+json" },
            ],
          },
        ];
      },
    ],
    [
      "bodyless validation mistakenly treated as JSON",
      (f) => {
        f.admissions.set(archive, {
          ...f.admissions.get(archive)!,
          mandatoryChecks: "input-and-json-data",
        });
      },
    ],
  ])(
    "rejects unsupported %s even with current effective evidence",
    (_, change) => {
      const f = serviceFixtures();
      change(f);
      rejected(
        generateDirectServices(f.input, f.endpointIds, f.effectiveFor()),
      );
    },
  );

  test("returns no artifacts if the shared type plan fails", () => {
    const f = serviceFixtures();
    rejected(
      generateDirectServices(
        { ...f.input, generatedRoot: "../outside" },
        f.endpointIds,
        f.authority,
      ),
      "GEN_INVALID_ROOT",
    );
  });

  test("returns no artifacts if a selected type fails to render", () => {
    const f = serviceFixtures();
    const schema = f.endpoints[read]!.success[0]!.media[0]!.schema!;
    f.schemas[schema]!.readOnly = true;
    rejected(
      generateDirectServices(f.input, f.endpointIds, f.effectiveFor()),
      "GEN_SCHEMA_UNSUPPORTED",
    );
  });

  test("renderer rejects stale validation evidence even when given the old type plan", () => {
    const f = serviceFixtures();
    const { typePlan, targets } = unwrap(
      planDirectServices(f.input, f.endpointIds, f.authority),
    );
    const schema = f.endpoints[read]!.parameters[0]!.schema;
    f.schemas[schema]!.constraints = { minLength: 2 };
    rejected(renderDirectServices(f.input, typePlan, targets, f.authority));
  });

  test("renderer rejects wrong dependencies and duplicate producers even given planned targets", () => {
    const f = serviceFixtures();
    const { typePlan, targets } = unwrap(
      planDirectServices(f.input, f.endpointIds, f.authority),
    );
    const [target] = targets;
    rejected(
      renderDirectServices(
        f.input,
        typePlan,
        [{ ...target!, dependencies: [] }],
        f.authority,
      ),
      "GEN_SERVICE_PLAN_INVALID",
    );
    rejected(
      renderDirectServices(
        f.input,
        typePlan,
        [...targets, target!],
        f.authority,
      ),
      "GEN_SERVICE_PLAN_INVALID",
    );
  });
});
