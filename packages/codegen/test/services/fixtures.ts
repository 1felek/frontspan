import type {
  ContractIR,
  ExposedContract,
  Parameter,
  SourceOperation,
} from "@frontspan/core";
import type {
  GenerationInput,
  ResolvedPlan,
} from "../../src/internal/contracts.js";
import { planGeneration } from "../../src/plan/index.js";
import { directOperationDigest } from "../../src/services/admission.js";
import type { DirectServiceAdmission } from "../../src/services/index.js";
import { def, node, resourceId, root } from "../types/synthetic.js";

export function serviceFixtures() {
  const scalar = node("/widgets/id", { types: ["string"] });
  const queryScalar = node("/widgets/limit", {
    types: ["integer"],
    constraints: { minimum: 1 },
  });
  const widgetName = node("/widgets/name", {
    types: ["string"],
    constraints: { minLength: 2 },
  });
  const body = node(def("Widget"), {
    types: ["object"],
    properties: { name: widgetName.id },
    required: ["name"],
    additionalProperties: false,
  });
  const schemas = Object.fromEntries(
    [scalar, queryScalar, widgetName, body].map((s) => [s.id, s]),
  );
  const json = [{ contentType: "application/json", schema: body.id }];
  const param = (
    name: string,
    location: "path" | "query",
    schema: typeof scalar,
  ): Parameter => ({
    name,
    in: location,
    schema: schema.id,
    required: location === "path",
    style: location === "path" ? "simple" : "form",
    allowReserved: false,
    explode: location === "query",
    origin: schema.origin,
  });
  const configs = [
    ["readWidget", "GET", "/widgets/{id}", "200"],
    ["createWidget", "POST", "/widgets", "201"],
    ["archiveWidget", "POST", "/widgets/archive", "204"],
  ] as const;
  const endpoints: Record<string, ExposedContract> = {};
  const operations: Record<string, SourceOperation> = {};
  const admissions = new Map<string, DirectServiceAdmission>();
  for (const [name, method, path, status] of configs) {
    const id = `widgets.${name}`;
    const operationId = JSON.stringify([resourceId, method, path]);
    const parameters =
      method === "GET"
        ? [
            param("zone", "query", scalar),
            param("id", "path", scalar),
            param("limit", "query", queryScalar),
          ]
        : [];
    const success = [
      { status, media: status === "204" ? [] : json, headers: {} },
    ];
    const request =
      method === "POST" ? { required: true, media: json } : undefined;
    endpoints[id] = {
      id,
      name,
      domain: "widgets",
      source: { resourceId, operationId },
      execution: { mode: "direct" },
      parameters,
      ...(request && { request }),
      success,
      errors: [],
      responseKind: status === "204" ? "empty" : "data",
      policyRef: "test-public-direct",
      query: { kind: method === "GET" ? "query" : "mutation" },
    };
    operations[operationId] = {
      id: operationId,
      method,
      path,
      tags: [],
      origin: scalar.origin,
      parameters,
      responses: success,
      security: [],
      ...(request && { request }),
    };
  }
  const ir: ContractIR = {
    irVersion: 1,
    endpoints,
    schemas,
    sources: {
      [resourceId]: {
        id: resourceId,
        resourceId,
        kind: "openapi",
        version: "2.0",
        documentDigest: `sha256:${"0".repeat(64)}`,
        operations,
        securitySchemes: {},
      },
    },
  };
  const input: GenerationInput = { ir, generatedRoot: root };
  function plan(): ResolvedPlan {
    const result = planGeneration(input);
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    return result.value;
  }
  const { inputDigest } = plan();
  const policyDigest = `sha256:${"f".repeat(64)}`;
  const authority = { policyDigest, admissions };
  for (const [name, method, path, status] of configs) {
    const endpointId = `widgets.${name}`;
    const endpoint = endpoints[endpointId]!;
    admissions.set(endpointId, {
      policyRef: endpoint.policyRef,
      access: "public-direct",
      inputDigest,
      policyDigest,
      operationDigest: directOperationDigest(ir, endpoint)!,
      source: { ...endpoint.source, method, path, swaggerBasePath: "/" },
      mandatoryChecks: status === "204" ? "input" : "input-and-json-data",
    });
  }
  function effectiveFor() {
    const { inputDigest } = plan();
    return {
      ...authority,
      admissions: new Map(
        [...admissions].map(([id, proof]) => [
          id,
          {
            ...proof,
            inputDigest,
            operationDigest: directOperationDigest(ir, endpoints[id]!)!,
          },
        ]),
      ),
    };
  }
  return {
    input,

    endpoints,
    operations,
    schemas,
    endpointIds: Object.keys(endpoints),
    admissions,
    authority,
    effectiveFor,
  };
}
