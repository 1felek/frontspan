import type { Project, StudioRpcV1, V1 } from "../rpc.js";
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

function response<T>(result: T, status: number): Response {
  return Response.json({ schemaVersion: 1, result } satisfies V1<T>, {
    status,
  });
}

// This fixture never delegates to browser fetch or uses actual project data.
export function createProjectStub(
  project: ProjectReply = { ok: true, data: demoProject },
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
    return response({ error: "not-found" }, 404);
  };
}
