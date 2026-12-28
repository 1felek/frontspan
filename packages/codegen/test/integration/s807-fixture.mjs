import { configured, encode } from "../../../../scripts/oas30-fixture.mjs";
import { provision } from "../../../../scripts/oas30-replay-codec.mjs";

export const endpoints = ["catalog", "orders"].map((domain) => ({
  id: domain + ".detail",
  name: domain + "Item",
  source: { method: "GET", path: "/" + domain + "/items/{itemId}" },
}));

export function document(kind, version = "3.0.3") {
  if (
    ![
      "base",
      "optional",
      "required",
      "tag",
      "wide",
      "raw",
      "combined",
    ].includes(kind)
  )
    throw new Error("Unknown inventory fixture");
  const paths = {};
  for (const { id, source } of endpoints) {
    const parameters = [
      {
        in: "path",
        name: "itemId",
        required: true,
        schema: { type: "string" },
      },
    ];
    const catalog = id === "catalog.detail";
    if (catalog && ["optional", "required", "combined"].includes(kind))
      parameters.push({
        in: "query",
        name: "locale",
        required: kind === "required",
        style: "form",
        explode: true,
        schema: { type: "string" },
      });
    paths[source.path] = {
      get: {
        ...(catalog && kind === "tag" && { tags: ["catalog"] }),
        parameters,
        responses: {
          200: {
            description: "OK",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Item" },
              },
            },
          },
        },
      },
    };
  }
  const states = ["active", "paused"];
  if (kind === "wide" || kind === "combined") states.push("archived");
  return {
    openapi: version,
    info: { title: "synthetic", version: "1" },
    paths,
    components: {
      schemas: {
        Item: {
          type: "object",
          required: ["id", "state"],
          properties: {
            id: { type: "string" },
            state: { type: "string", enum: states },
          },
        },
      },
    },
  };
}

export async function side(role, kind, version = "3.0.3", format = "json") {
  const text = encode(document(kind, version), format);
  return configured(
    kind === "raw" ? text + "\n" : text,
    format,
    endpoints,
    (request) => provision(role, request),
    undefined,
    "inventory",
  );
}
