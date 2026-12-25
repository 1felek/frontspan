import type { EndpointConfig } from "@frontspan/core";
import { normalize } from "../src/normalize/index.js";
import { isObject } from "../src/normalize/context.js";
import { importPinnedSwaggerOffline } from "../src/resolve/index.js";
import { select } from "../src/select/index.js";

/** Private #107 transition only. The ordinary producer's defaulted basePath
 * cannot distinguish an explicit root from an absent declaration. */
export function selectRuntimeSwagger(
  rootFile: string,
  rawDigest: string,
  endpoint: EndpointConfig,
) {
  const { resourceId, id, source } = endpoint;
  if (
    resourceId !== "widgets" ||
    id !== "widgets.read" ||
    endpoint.execution.mode !== "direct" ||
    source.method !== "GET" ||
    source.path !== "/widgets/{id}" ||
    endpoint.domain !== "widgets" ||
    endpoint.name !== "readWidget" ||
    endpoint.query?.kind !== "none" ||
    endpoint.response.kind !== "data" ||
    endpoint.response.mapping !== undefined
  )
    return;
  const imported = importPinnedSwaggerOffline(
    { rootFile, resourceId },
    rawDigest,
  );
  if (!imported.ok) return;
  const { documents, rootDocumentId } = imported.value;
  const root = documents[rootDocumentId];
  if (
    root.rawDigest !== rawDigest ||
    !isObject(root.json) ||
    !Object.hasOwn(root.json, "basePath") ||
    root.json.basePath !== "/"
  )
    return;
  const normalized = normalize(imported.value);
  if (!normalized.ok) return;
  const { catalog, operationFindings } = normalized.value;
  const selected = select(
    catalog,
    [{ ...endpoint, query: endpoint.query, policyRef: id }],
    operationFindings,
  );
  if (!selected.ok) return;
  return {
    resourceId,
    rawDigest: root.rawDigest,
    originalBasePath: root.json.basePath,
    catalog,
    operationFindings,
    selectedIR: selected.value,
  } as const;
}
