import type { EndpointConfig, ExposedContract } from "@frontspan/core";
import { canonicalJson } from "../plan/canonical.js";

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

export function matchesAuthoredEndpoint(
  exposed: ExposedContract | undefined,
  authored: EndpointConfig,
): boolean {
  const { id, resourceId, source, name, domain, execution, response, query } =
    authored;
  return (
    exposed !== undefined &&
    exposed.source.resourceId === resourceId &&
    exposed.source.operationId ===
      JSON.stringify([resourceId, source.method, source.path]) &&
    exposed.id === id &&
    exposed.name === name &&
    exposed.domain === domain &&
    exposed.policyRef === id &&
    same(exposed.execution, execution) &&
    same(exposed.query, query ?? { kind: "none" }) &&
    exposed.responseKind === response.kind &&
    same(
      exposed.responseMapping ?? {},
      "mapping" in response ? (response.mapping ?? {}) : {},
    )
  );
}
