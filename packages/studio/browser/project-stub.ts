import type { Preview, Project, StudioRpcV1, V1 } from "../src/rpc.js";
import type { BrowserFetch } from "./project-client.ts";

export const demoCode = "0123456789abcdef0123456789abcdef";
const demoToken = "f".repeat(64);
export const demoProject = {
  configVersion: 1,
  profile: "demo",
  resources: [{ id: "inventory" }, { id: "shipping" }],
  endpoints: [
    { id: "inventory.list", resourceId: "inventory", mode: "direct" },
    { id: "shipping.quote", resourceId: "shipping", mode: "proxy" },
  ],
  diagnostics: [],
} as const satisfies Project;

type ProjectReply = Exclude<
  StudioRpcV1["GET /api/v1/project"][1]["result"],
  { error: string }
>;

export const demoPreview = {
  classification: "review-required",
  planDigest:
    "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  impact: {
    endpointIds: ["shipping.quote", "inventory.list"],
    artifactCount: 3,
  },
  changes: {
    "metadata-only": 0,
    compatible: 1,
    "review-required": 2,
    breaking: 0,
  },
} as const satisfies Preview;

type ServiceReply<
  Route extends "POST /api/v1/check" | "POST /api/v1/sync/preview",
> = Exclude<StudioRpcV1[Route][1]["result"], { error: string }>;
type SyncFixtures = {
  check?: () => ServiceReply<"POST /api/v1/check">;
  preview?: () => ServiceReply<"POST /api/v1/sync/preview">;
  delayMs?: number;
};

function waitForDemoRead(ms: number, signal: AbortSignal | null | undefined) {
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function response<T>(result: T, status: number): Response {
  return Response.json({ schemaVersion: 1, result } satisfies V1<T>, {
    status,
  });
}

// This fixture never delegates to browser fetch or uses actual project data.
export function createProjectStub(
  project: ProjectReply = { ok: true, data: demoProject },
  sync: SyncFixtures = {},
): BrowserFetch {
  let paired = false;
  return async (path, init) => {
    const headers = new Headers(init.headers);
    if (headers.get("X-Frontspan-RPC") !== "1")
      return response({ error: "forbidden" }, 403);
    if (path === "/api/v1/pair" && init.method === "POST") {
      if (
        paired ||
        headers.get("Content-Type") !== "application/json" ||
        init.body !== JSON.stringify({ code: demoCode })
      )
        return response({ error: "unauthorized" }, 401);
      paired = true;
      return response({ token: demoToken }, 200);
    }
    if (
      path === "/api/v1/project" &&
      init.method === "GET" &&
      init.body === undefined
    ) {
      if (!paired || headers.get("Authorization") !== `Bearer ${demoToken}`)
        return response({ error: "unauthorized" }, 401);
      return response(
        project,
        project.ok
          ? 200
          : project.reason === "evidence-unavailable"
            ? 403
            : 422,
      );
    }
    if (path === "/api/v1/check" || path === "/api/v1/sync/preview") {
      if (!paired || headers.get("Authorization") !== `Bearer ${demoToken}`)
        return response({ error: "unauthorized" }, 401);
      if (
        init.method !== "POST" ||
        headers.get("Content-Type") !== "application/json" ||
        init.body !== "{}"
      )
        return response({ error: "invalid-request" }, 400);
      if (sync.delayMs) await waitForDemoRead(sync.delayMs, init.signal);
      const result =
        path === "/api/v1/check"
          ? (sync.check?.() ?? { ok: true, data: { status: "clean" } })
          : (sync.preview?.() ?? { ok: true, data: demoPreview });
      return response(
        result,
        result.ok
          ? 200
          : result.reason === "evidence-unavailable"
            ? 403
            : result.reason === "stale" ||
                result.reason === "ownership-conflict"
              ? 409
              : 422,
      );
    }
    return response({ error: "not-found" }, 404);
  };
}
