import type {
  AuthoredResourceConfig,
  EndpointConfig,
  OfflineResourceConfig,
  ResourceConfig,
  ValueRef,
} from "../src/index.js";
import { loadConfig } from "../src/load-config.js";

export function legacyDestination(resource: ResourceConfig): ValueRef {
  return resource.upstream.baseUrl;
}

const offline = {
  schemaVersion: 1,
  id: "catalog",
  kind: "http",
  contract: { kind: "file", path: "contracts/catalog.json" },
} as const satisfies OfflineResourceConfig;

export const authoredOffline: AuthoredResourceConfig = offline;
// @ts-expect-error An offline resource cannot be passed to a runtime-only consumer.
export const runtimeOffline: ResourceConfig = offline;
const remote = {
  ...offline,
  contract: { kind: "url", url: { kind: "env", name: "CONTRACT_URL" } },
} as const;
// @ts-expect-error A contract URL requires a runtime upstream.
export const remoteOffline: AuthoredResourceConfig = remote;
// @ts-expect-error Offline resources do not have runtime settings.
export const offlineWithDefaults: AuthoredResourceConfig = {
  ...offline,
  defaults: {},
};

export async function firstRuntimeDestination(root: string) {
  const result = await loadConfig(root);
  if (!result.ok) return;
  for (const { value } of result.config.resources) {
    // @ts-expect-error Not every loaded resource has an upstream.
    const upstream: ResourceConfig["upstream"] = value.upstream;
    void upstream;
    if (value.upstream) return legacyDestination(value);
  }
}

const endpoint = {
  schemaVersion: 1,
  id: "catalog.read",
  resourceId: offline.id,
  source: { method: "GET", path: "/items" },
  domain: "catalog",
  name: "readCatalog",
  execution: { mode: "types-only" },
  response: { kind: "data" },
} as const satisfies EndpointConfig;

export const noQuery: EndpointConfig = { ...endpoint, query: { kind: "none" } };
// @ts-expect-error Types-only endpoints cannot declare runtime policies.
export const offlinePolicy: EndpointConfig = { ...endpoint, policies: {} };
// @ts-expect-error Types-only endpoints cannot request a query helper.
export const offlineQuery: EndpointConfig = {
  ...endpoint,
  query: { kind: "query" },
};
export const direct: EndpointConfig = {
  ...endpoint,
  execution: { mode: "direct" },
  query: { kind: "query" },
  policies: {},
};
