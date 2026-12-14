import type {
  Check,
  CheckFault,
  Classification,
  ConfigFault,
  Diagnostic,
  Preview,
  Project,
  StudioRpcV1,
  TransportError,
} from "../src/rpc.js";

export type BrowserFetch = (
  path: string,
  init: RequestInit,
) => Promise<Response>;
type PairReply = StudioRpcV1["POST /api/v1/pair"][1]["result"];
type ProjectReply = StudioRpcV1["GET /api/v1/project"][1]["result"];
type CheckReply = StudioRpcV1["POST /api/v1/check"][1]["result"];
type PreviewReply = StudioRpcV1["POST /api/v1/sync/preview"][1]["result"];
type RequestFailure = Readonly<{ error: "unavailable" | "cancelled" }>;

const pairPath = "/api/v1/pair";
const projectPath = "/api/v1/project";
const checkPath = "/api/v1/check";
const previewPath = "/api/v1/sync/preview";
export const classificationLabels = {
  "metadata-only": "Metadata only",
  compatible: "Compatible",
  "review-required": "Review required",
  breaking: "Breaking",
} satisfies Record<Classification, string>;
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

const checkFaultStatus = {
  "evidence-unavailable": 403,
  "invalid-baseline": 422,
  "ownership-conflict": 409,
  stale: 409,
} satisfies Record<CheckFault, number>;

const previewFaultStatus = {
  ...checkFaultStatus,
  "invalid-transition": 422,
  "result-too-large": 422,
} satisfies Record<
  Exclude<PreviewReply, { error: string } | { ok: true }>["reason"],
  number
>;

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

function serviceReply(
  value: unknown,
  status: number,
  isData: (value: unknown) => boolean,
  faults: Readonly<Record<string, number>>,
): boolean {
  if (transportError(value, status)) return true;
  return status === 200
    ? exact(value, "ok", "data") && value.ok === true && isData(value.data)
    : exact(value, "ok", "reason", "diagnostics") &&
        value.ok === false &&
        known(faults, value.reason) &&
        faults[value.reason] === status &&
        diagnostics(value.diagnostics);
}

function projectReply(value: unknown, status: number): value is ProjectReply {
  return serviceReply(value, status, project, faultStatus);
}

function check(value: unknown): value is Check {
  return exact(value, "status") && value.status === "clean";
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function preview(value: unknown): value is Preview {
  return (
    exact(value, "classification", "planDigest", "impact", "changes") &&
    known(classificationLabels, value.classification) &&
    matches(value.planDigest, /^sha256:[0-9a-f]{64}$/) &&
    exact(value.impact, "endpointIds", "artifactCount") &&
    Array.isArray(value.impact.endpointIds) &&
    value.impact.endpointIds.every((id: unknown) => matches(id, endpoint)) &&
    count(value.impact.artifactCount) &&
    exact(
      value.changes,
      "metadata-only",
      "compatible",
      "review-required",
      "breaking",
    ) &&
    Object.values(value.changes).every(count)
  );
}

function checkReply(value: unknown, status: number): value is CheckReply {
  return serviceReply(value, status, check, checkFaultStatus);
}

function previewReply(value: unknown, status: number): value is PreviewReply {
  return serviceReply(value, status, preview, previewFaultStatus);
}

async function request<T>(
  fetch: BrowserFetch,
  path:
    | typeof pairPath
    | typeof projectPath
    | typeof checkPath
    | typeof previewPath,
  init: RequestInit,
  isReply: (value: unknown, status: number) => value is T,
): Promise<T | RequestFailure> {
  if (init.signal?.aborted) return { error: "cancelled" };
  try {
    const response = await fetch(path, {
      ...init,
      mode: "same-origin",
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
    if (init.signal?.aborted) return { error: "cancelled" };
    const envelope: unknown = await response.json();
    if (init.signal?.aborted) return { error: "cancelled" };
    if (
      exact(envelope, "schemaVersion", "result") &&
      envelope.schemaVersion === 1 &&
      isReply(envelope.result, response.status)
    )
      return envelope.result;
  } catch {
    // Do not retain or display browser/server exception details.
  }
  return { error: init.signal?.aborted ? "cancelled" : "unavailable" };
}

export function createProjectClient(fetch: BrowserFetch) {
  let token: string | undefined;

  async function read<
    T extends TransportError | ProjectReply | CheckReply | PreviewReply,
  >(
    path: typeof projectPath | typeof checkPath | typeof previewPath,
    isReply: (value: unknown, status: number) => value is T,
    signal?: AbortSignal,
  ): Promise<T | TransportError | RequestFailure> {
    if (!token) return { error: "unauthorized" };
    const headers: Record<string, string> = {
      "X-Frontspan-RPC": "1",
      Authorization: `Bearer ${token}`,
    };
    const init: RequestInit = { headers };
    if (signal) init.signal = signal;
    if (path === projectPath) {
      init.method = "GET";
    } else {
      init.method = "POST";
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(
        {} satisfies StudioRpcV1[
          "POST /api/v1/check" | "POST /api/v1/sync/preview"][0],
      );
    }
    const result = await request(fetch, path, init, isReply);
    if ("error" in result && result.error === "unauthorized") token = undefined;
    return result;
  }

  return {
    async pair(
      code: string,
    ): Promise<{ paired: true } | TransportError | RequestFailure> {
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
    refresh: () => read(projectPath, projectReply),
    check: (signal?: AbortSignal) => read(checkPath, checkReply, signal),
    preview: (signal?: AbortSignal) => read(previewPath, previewReply, signal),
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
