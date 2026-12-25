import type { LoadedConfig, ValueRef } from "@frontspan/core";
import type { EffectiveConfigResult } from "@frontspan/core/config";
import { canonicalJson } from "../src/plan/canonical.js";
import type { VerifiedSnapshot } from "../src/sync/snapshot.js";
import { matchesAuthoredEndpoint } from "../src/sync/authored-selection.js";

export const rawPath = "frontspan/contracts/widgets.swagger.json";
const route = "/widgets/{id}";
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

// Core has already checked URL syntax, canonical distinctness and public env
// policy. No resolution here: B3 still requires independent destination proof.
function eligibleReference(ref: ValueRef, backend: boolean) {
  if (ref.kind === "env")
    return backend && !ref.name.startsWith("NEXT_PUBLIC_");
  return (
    /^https:\/\/[a-z0-9.-]+(?::443)?(?:\/[a-zA-Z0-9._~-]+)*\/?$/u.test(
      ref.value,
    ) && !/\/\.{1,2}(?:\/|$)/u.test(ref.value)
  );
}

export function eligibleConfig(
  config: LoadedConfig,
  effective: Extract<EffectiveConfigResult, { ok: true }>["config"],
  mode: "types-only" | "direct",
) {
  const runtime = mode === "direct";
  if (
    config.resources.length !== 1 ||
    config.endpoints.length !== 1 ||
    config.environments.length
  )
    return false;
  const resource = config.resources[0].value;
  const endpoint = config.endpoints[0].value;
  const upstream = resource.upstream?.baseUrl;
  const direct = resource.direct?.publicBaseUrl;
  if (
    runtime &&
    (!upstream ||
      !direct ||
      !eligibleReference(upstream, true) ||
      !eligibleReference(direct, false) ||
      resource.direct?.allowed !== true ||
      (resource.upstream?.auth && resource.upstream.auth.kind !== "none"))
  )
    return false;
  if (
    !same(
      config.root.value.modules,
      runtime ? { codegen: true, validation: true } : { codegen: true },
    ) ||
    !same(config.root.value, {
      schemaVersion: 1,
      project: config.root.value.project,
      modules: config.root.value.modules,
    }) ||
    !same(config.paths, {
      generated: "src/generated",
      resources: "frontspan/resources",
      endpoints: "frontspan/endpoints",
      environments: "frontspan/environments",
    }) ||
    config.resources[0].file !== "frontspan/resources/widgets.json" ||
    config.endpoints[0].file !== "frontspan/endpoints/widgets/read.json" ||
    !same(resource, {
      schemaVersion: 1,
      id: "widgets",
      kind: "http",
      contract: { kind: "file", path: rawPath },
      ...(runtime && { upstream: resource.upstream, direct: resource.direct }),
    }) ||
    !same(endpoint, {
      schemaVersion: 1,
      id: "widgets.read",
      resourceId: "widgets",
      domain: "widgets",
      name: "readWidget",
      source: { method: "GET", path: route },
      execution: { mode },
      response: { kind: "data" },
      query: { kind: "none" },
      ...(runtime &&
        endpoint.policies && {
          policies: { validation: "strict", retries: 0 },
        }),
    })
  )
    return false;
  const policy = effective.endpoints[0];
  const destination = effective.resources[0];
  return (
    effective.profile === null &&
    effective.endpoints.length === 1 &&
    effective.resources.length === 1 &&
    policy.id === endpoint.id &&
    policy.resourceId === resource.id &&
    policy.executionMode === mode &&
    same(policy.policies, {
      timeoutMs: 15000,
      retries: 0,
      validation: "strict",
    }) &&
    destination.id === resource.id &&
    same(
      [destination.upstreamBaseUrl ?? null, destination.publicBaseUrl ?? null],
      [upstream ?? null, direct ?? null],
    )
  );
}

/** Only the selected #107 closure, not the whole (also unselected) catalog.
 * verifySnapshot already enforces identity projection and schema graph closure. */
export function eligibleSelection(
  verified: VerifiedSnapshot,
  config: LoadedConfig,
) {
  const { selectedIR: ir, snapshot } = verified;
  const source = ir.sources.widgets;
  const endpoint = ir.endpoints["widgets.read"];
  if (
    !source ||
    !endpoint ||
    !matchesAuthoredEndpoint(endpoint, config.endpoints[0].value)
  )
    return false;
  const operation = source.operations[endpoint.source.operationId];
  const [parameter] = operation.parameters;
  const [response] = operation.responses;
  if (
    snapshot.basePath !== "/" ||
    Object.keys(ir.endpoints).length !== 1 ||
    endpoint.responseMapping !== undefined ||
    operation.security.length ||
    operation.request ||
    operation.origin.documentId !== "root" ||
    Object.keys(source.securitySchemes).length !== 0 ||
    operation.parameters.length !== 1 ||
    parameter.name !== "id" ||
    parameter.in !== "path" ||
    !parameter.required ||
    parameter.origin.documentId !== "root" ||
    operation.responses.length !== 1 ||
    response.status !== "200" ||
    Object.keys(response.headers).length ||
    response.media.length !== 1 ||
    response.media[0].contentType !== "application/json"
  )
    return false;
  const widget = JSON.stringify(["widgets", "root", "/definitions/Widget"]);
  const field = JSON.stringify([
    "widgets",
    "root",
    "/definitions/Widget/properties/id",
  ]);
  const responseId = response.media[0].schema;
  if (!responseId) return false;
  function shape(id: string, expected: unknown) {
    const { origin, id: identity, ...schema } = ir.schemas[id];
    return (
      identity === id && origin.documentId === "root" && same(schema, expected)
    );
  }
  return (
    shape(parameter.schema, { types: ["string"] }) &&
    shape(responseId, { ref: widget }) &&
    shape(widget, {
      types: ["object"],
      properties: { id: field },
      required: ["id"],
      additionalProperties: false,
    }) &&
    shape(field, { types: ["string"] })
  );
}
