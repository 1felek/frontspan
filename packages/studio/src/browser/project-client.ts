import type {
  ConfigFault,
  Diagnostic,
  Project,
  StudioRpcV1,
  TransportError,
} from "../rpc.js";

export type BrowserFetch = (
  path: string,
  init: RequestInit,
) => Promise<Response>;
type PairReply = StudioRpcV1["POST /api/v1/pair"][1]["result"];
type ProjectReply = StudioRpcV1["GET /api/v1/project"][1]["result"];
type Unavailable = Readonly<{ error: "unavailable" }>;

const pairPath = "/api/v1/pair";
const projectPath = "/api/v1/project";
const codePattern = /^[0-9a-f]{32}$/;
const tokenPattern = /^[0-9a-f]{64}$/;
const slug = /^[a-z][a-z0-9-]{0,62}$/;
const endpoint = /^[a-z][a-z0-9-]{0,62}\.[a-z][a-z0-9-]{0,62}$/;

export const diagnosticText = {
  CONFIG_INVALID: "Configuration is invalid.",
  EVIDENCE_UNAVAILABLE: "Required evidence is unavailable.",
  BASELINE_INVALID: "The baseline is invalid.",
  TRANSITION_INVALID: "The transition is invalid.",
  OWNERSHIP_CONFLICT: "Generated artifacts conflict with the baseline.",
  STALE: "The project changed during the read.",
  RESULT_TOO_LARGE: "The result exceeds the display limit.",
} satisfies Record<Diagnostic["code"], string>;

const transportStatus = {
  "invalid-request": 400,
  unauthorized: 401,
  forbidden: 403,
  "not-found": 404,
  "method-not-allowed": 405,
  "too-large": 413,
  "response-too-large": 422,
  busy: 429,
  deadline: 504,
  internal: 500,
} satisfies Record<TransportError["error"], number>;

const faultStatus = {
  "invalid-config": 422,
  "evidence-unavailable": 403,
  "result-too-large": 422,
} satisfies Record<ConfigFault, number>;

function exact<K extends string>(
  value: unknown,
  ...keys: K[]
): value is Record<K, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function matches(value: unknown, pattern: RegExp): value is string {
  // Reject a trailing line break as well as characters outside the wire grammar.
  return typeof value === "string" && pattern.exec(value)?.[0] === value;
}

function known<T extends object>(map: T, key: unknown): key is keyof T {
  return typeof key === "string" && Object.hasOwn(map, key);
}

function diagnostics(value: unknown): value is readonly Diagnostic[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item: unknown) =>
        exact(item, "code", "severity") &&
        known(diagnosticText, item.code) &&
        item.severity === "error",
    )
  );
}

function project(value: unknown): value is Project {
  return (
    exact(
      value,
      "configVersion",
      "profile",
      "resources",
      "endpoints",
      "diagnostics",
    ) &&
    value.configVersion === 1 &&
    (value.profile === null || matches(value.profile, slug)) &&
    Array.isArray(value.resources) &&
    value.resources.every(
      (item: unknown) => exact(item, "id") && matches(item.id, slug),
    ) &&
    Array.isArray(value.endpoints) &&
    value.endpoints.every(
      (item: unknown) =>
        exact(item, "id", "resourceId", "mode") &&
        matches(item.id, endpoint) &&
        matches(item.resourceId, slug) &&
        (item.mode === "direct" || item.mode === "proxy"),
    ) &&
    diagnostics(value.diagnostics)
  );
}

function transportError(
  value: unknown,
  status: number,
): value is TransportError {
  return (
    exact(value, "error") &&
    known(transportStatus, value.error) &&
    transportStatus[value.error] === status
  );
}

function pairReply(value: unknown, status: number): value is PairReply {
  return (
    transportError(value, status) ||
    (status === 200 &&
      exact(value, "token") &&
      matches(value.token, tokenPattern))
  );
}

function projectReply(value: unknown, status: number): value is ProjectReply {
  if (transportError(value, status)) return true;
  return status === 200
    ? exact(value, "ok", "data") && value.ok === true && project(value.data)
    : exact(value, "ok", "reason", "diagnostics") &&
        value.ok === false &&
        known(faultStatus, value.reason) &&
        faultStatus[value.reason] === status &&
        diagnostics(value.diagnostics);
}

async function request<T>(
  fetch: BrowserFetch,
  path: typeof pairPath | typeof projectPath,
  init: RequestInit,
  isReply: (value: unknown, status: number) => value is T,
): Promise<T | Unavailable> {
  try {
    const response = await fetch(path, {
      ...init,
      mode: "same-origin",
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
    const envelope: unknown = await response.json();
    if (
      exact(envelope, "schemaVersion", "result") &&
      envelope.schemaVersion === 1 &&
      isReply(envelope.result, response.status)
    )
      return envelope.result;
  } catch {
    // Do not retain or display browser/server exception details.
  }
  return { error: "unavailable" };
}

export function createProjectClient(fetch: BrowserFetch) {
  let token: string | undefined;
  return {
    async pair(
      code: string,
    ): Promise<{ paired: true } | TransportError | Unavailable> {
      if (!matches(code, codePattern)) return { error: "invalid-request" };
      const result = await request(
        fetch,
        pairPath,
        {
          method: "POST",
          headers: {
            "X-Frontspan-RPC": "1",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            code,
          } satisfies StudioRpcV1["POST /api/v1/pair"][0]),
        },
        pairReply,
      );
      if ("error" in result) return result;
      token = result.token;
      return { paired: true };
    },
    async refresh(): Promise<ProjectReply | Unavailable> {
      if (!token) return { error: "unauthorized" };
      const result = await request(
        fetch,
        projectPath,
        {
          method: "GET",
          headers: { "X-Frontspan-RPC": "1", Authorization: `Bearer ${token}` },
        },
        projectReply,
      );
      if ("error" in result && result.error === "unauthorized")
        token = undefined;
      return result;
    },
  };
}

export function takeLaunchCode(
  location: Pick<Location, "hash">,
  history: Pick<History, "replaceState">,
): string | undefined {
  const fragment = location.hash;
  if (!fragment) return undefined;
  history.replaceState(null, "", "/");
  try {
    const code = decodeURIComponent(fragment.slice(1));
    return matches(code, codePattern) ? code : undefined;
  } catch {
    return undefined;
  }
}
