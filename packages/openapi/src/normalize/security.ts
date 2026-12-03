import type {
  Json as IRJson,
  SecurityAlternative,
  SecurityScheme,
} from "@frontspan/core";
import type { Json } from "../internal/contracts.js";
import { child, Context, keys, ordered } from "./context.js";
import type { JsonObject, Location } from "./model.js";

type Flow = "implicit" | "password" | "clientCredentials" | "authorizationCode";
const flows: readonly Flow[] = [
  "implicit",
  "password",
  "clientCredentials",
  "authorizationCode",
];
const swaggerFlows = new Map<string, Flow>([
  ["implicit", "implicit"],
  ["password", "password"],
  ["application", "clientCredentials"],
  ["accessCode", "authorizationCode"],
]);

function oauthFlow(
  ctx: Context,
  at: Location,
  kind: Flow,
  value: JsonObject,
): IRJson {
  const scopeAt = child(at, "scopes");
  const scopes = ctx.object(value.scopes, scopeAt);
  const result: Record<string, IRJson> = {
    scopes: ordered(
      keys(scopes).map((name) => [
        name,
        ctx.text(scopes[name], child(scopeAt, name)),
      ]),
    ),
  };
  if (kind === "implicit" || kind === "authorizationCode") {
    result.authorizationUrl = ctx.text(
      value.authorizationUrl,
      child(at, "authorizationUrl"),
    );
  }
  if (kind !== "implicit")
    result.tokenUrl = ctx.text(value.tokenUrl, child(at, "tokenUrl"));
  if (value.refreshUrl !== undefined)
    result.refreshUrl = ctx.text(value.refreshUrl, child(at, "refreshUrl"));
  return result;
}

export function securitySchemes(
  ctx: Context,
  at: Location,
  raw: Json | undefined,
): Record<string, SecurityScheme> {
  const map = ctx.map(raw, at);
  return ordered(
    keys(map).map((name): [string, SecurityScheme] => {
      const [location, value] = ctx.referenceObject(child(at, name));
      switch (value.type) {
        case "basic":
          if (ctx.swagger) return [name, { kind: "http", scheme: "basic" }];
          break;
        case "http":
          if (!ctx.swagger)
            return [
              name,
              {
                kind: "http",
                scheme: ctx.text(value.scheme, child(location, "scheme")),
                ...(value.bearerFormat === undefined
                  ? {}
                  : {
                      bearerFormat: ctx.text(
                        value.bearerFormat,
                        child(location, "bearerFormat"),
                      ),
                    }),
              },
            ];
          break;
        case "apiKey": {
          const where = value.in;
          if (
            where !== "header" &&
            where !== "query" &&
            (where !== "cookie" || ctx.swagger)
          ) {
            ctx.invalid(
              child(location, "in"),
              "Invalid API key location for this dialect.",
            );
          }
          return [
            name,
            {
              kind: "apiKey",
              in: where,
              name: ctx.text(value.name, child(location, "name")),
            },
          ];
        }
        case "oauth2": {
          if (ctx.swagger) {
            const flowAt = child(location, "flow");
            const kind =
              swaggerFlows.get(ctx.text(value.flow, flowAt)) ??
              ctx.invalid(flowAt, "Unknown Swagger OAuth flow.");
            return [
              name,
              {
                kind: "oauth2",
                metadata: {
                  flows: { [kind]: oauthFlow(ctx, location, kind, value) },
                },
              },
            ];
          }
          const flowAt = child(location, "flows");
          const declared = ctx.object(value.flows, flowAt);
          return [
            name,
            {
              kind: "oauth2",
              metadata: {
                flows: ordered(
                  keys(declared)
                    .filter((key) => !key.startsWith("x-"))
                    .map((key) => {
                      const entry = child(flowAt, key);
                      const kind =
                        flows.find((flow) => flow === key) ??
                        ctx.invalid(entry, "Unknown OAuth flow.");
                      return [
                        kind,
                        oauthFlow(
                          ctx,
                          entry,
                          kind,
                          ctx.object(declared[key], entry),
                        ),
                      ];
                    }),
                ),
              },
            },
          ];
        }
        case "openIdConnect":
          if (!ctx.swagger)
            return [
              name,
              {
                kind: "openIdConnect",
                metadata: {
                  openIdConnectUrl: ctx.text(
                    value.openIdConnectUrl,
                    child(location, "openIdConnectUrl"),
                  ),
                },
              },
            ];
          break;
        case "mutualTLS":
          if (ctx.jsonSchema)
            return [name, { kind: "mutualTLS", metadata: {} }];
          break;
      }
      return ctx.invalid(
        child(location, "type"),
        "Invalid security scheme type for this dialect.",
      );
    }),
  );
}

export function securityRequirements(
  ctx: Context,
  at: Location,
  raw: Json,
  schemes: Record<string, SecurityScheme>,
): SecurityAlternative[] {
  return ctx.array(raw, at).map((item, index) => {
    const entry = child(at, index);
    const requirement = ctx.object(item, entry);
    return ordered(
      keys(requirement).map((name) => {
        const where = child(entry, name);
        if (!Object.hasOwn(schemes, name))
          ctx.fail(
            where,
            "IR_UNKNOWN_SECURITY_SCHEME",
            "A security requirement names an undeclared scheme.",
          );
        const scopes = ctx.strings(requirement[name], where);
        if (
          !ctx.jsonSchema &&
          scopes.length > 0 &&
          schemes[name].kind !== "oauth2" &&
          schemes[name].kind !== "openIdConnect"
        ) {
          ctx.invalid(
            where,
            "Scopes are not allowed for this security requirement in this dialect.",
          );
        }
        return [name, scopes];
      }),
    );
  });
}
