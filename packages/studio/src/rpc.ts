export type Digest = `sha256:${string}`; // validate exactly 64 lowercase hex digits
export type Diagnostic = Readonly<{
  code:
    | "CONFIG_INVALID"
    | "EVIDENCE_UNAVAILABLE"
    | "BASELINE_INVALID"
    | "TRANSITION_INVALID"
    | "OWNERSHIP_CONFLICT"
    | "STALE"
    | "RESULT_TOO_LARGE";
  severity: "error";
}>;
export type Fault =
  | "invalid-config"
  | "evidence-unavailable"
  | "invalid-baseline"
  | "invalid-transition"
  | "ownership-conflict"
  | "stale"
  | "result-too-large";
export type Result<T, F extends Fault> =
  | Readonly<{ ok: true; data: T }>
  | Readonly<{ ok: false; reason: F; diagnostics: readonly Diagnostic[] }>;
export type ConfigFault =
  "invalid-config" | "evidence-unavailable" | "result-too-large";
export type CheckFault =
  "evidence-unavailable" | "invalid-baseline" | "ownership-conflict" | "stale";
export type Project = Readonly<{
  configVersion: 1;
  profile: string | null;
  resources: readonly Readonly<{ id: string }>[];
  endpoints: readonly Readonly<{
    id: string;
    resourceId: string;
    mode: "direct" | "proxy";
  }>[];
  diagnostics: readonly Diagnostic[];
}>;
export type Classification =
  "metadata-only" | "compatible" | "review-required" | "breaking";
export type Check = Readonly<{ status: "clean" }>;
export type Preview = Readonly<{
  classification: Classification;
  planDigest: Digest;
  impact: Readonly<{ endpointIds: readonly string[]; artifactCount: number }>;
  changes: Readonly<Record<Classification, number>>;
}>;
export type ReadContext = Readonly<{ signal: AbortSignal }>;
export interface StudioReadService {
  project(context: ReadContext): Promise<Result<Project, ConfigFault>>;
  check(context: ReadContext): Promise<Result<Check, CheckFault>>;
  preview(
    context: ReadContext,
  ): Promise<
    Result<Preview, CheckFault | "invalid-transition" | "result-too-large">
  >;
}

export type Empty = Readonly<Record<string, never>>;
export type PairRequest = Readonly<{ code: string }>;
export type PairSuccess = Readonly<{ token: string }>;
export type V1<T> = Readonly<{ schemaVersion: 1; result: T }>;
export type TransportError = Readonly<{
  error:
    | "invalid-request"
    | "unauthorized"
    | "forbidden"
    | "not-found"
    | "method-not-allowed"
    | "too-large"
    | "response-too-large"
    | "busy"
    | "deadline"
    | "internal";
}>;
export interface StudioRpcV1 {
  "POST /api/v1/pair": [PairRequest, V1<PairSuccess | TransportError>];
  "GET /api/v1/project": [
    never,
    V1<Awaited<ReturnType<StudioReadService["project"]>> | TransportError>,
  ];
  "POST /api/v1/check": [
    Empty,
    V1<Awaited<ReturnType<StudioReadService["check"]>> | TransportError>,
  ];
  "POST /api/v1/sync/preview": [
    Empty,
    V1<Awaited<ReturnType<StudioReadService["preview"]>> | TransportError>,
  ];
}
