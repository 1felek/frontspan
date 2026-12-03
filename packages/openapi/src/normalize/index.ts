import type {
  HttpMethod,
  SourceContract,
  SourceOperation,
} from "@frontspan/core";
import { operationIdentity, type Normalize } from "../internal/contracts.js";
import { child, Context, InvalidInput, keys, ordered } from "./context.js";
import type { JsonObject, Location } from "./model.js";
import { Schemas } from "./schemas.js";
import { securityRequirements, securitySchemes } from "./security.js";
import { diagnoseParameterShapes, parameters, Transport } from "./transport.js";

const methods = new Map<string, HttpMethod>([
  ["get", "GET"],
  ["post", "POST"],
  ["put", "PUT"],
  ["patch", "PATCH"],
  ["delete", "DELETE"],
  ["head", "HEAD"],
  ["options", "OPTIONS"],
]);

function optionalText(
  ctx: Context,
  value: JsonObject,
  at: Location,
  key: string,
): string | undefined {
  return value[key] === undefined
    ? undefined
    : ctx.text(value[key], child(at, key));
}

function template(
  ctx: Context,
  at: Location,
  path: string,
): { shape: string; names: Set<string> } {
  const names = new Set<string>();
  if (!path.startsWith("/"))
    ctx.invalid(at, "An operation path must start with a slash.");
  const expression = /\{([^/{}]+)\}/gu;
  const shape = path.replaceAll(expression, (_, name: string) => {
    names.add(name);
    return "{}";
  });
  if (/[{}]/.test(path.replaceAll(expression, ""))) {
    ctx.invalid(at, "The path template has an invalid parameter expression.");
  }
  return { shape, names };
}

function rootContract(ctx: Context, schemas: Schemas): SourceContract {
  const { input, root: at } = ctx;
  if (!ctx.swagger && !ctx.jsonSchema && !/^3\.0\.\d+$/.test(input.dialect)) {
    ctx.fail(
      at,
      "OAS_UNSUPPORTED_VERSION",
      "The resolved input has an unsupported OpenAPI version.",
    );
  }
  const root = ctx.object(ctx.value(at), at);
  const version = ctx.swagger ? "swagger" : "openapi";
  if (root[version] !== input.dialect)
    ctx.invalid(
      child(at, version),
      "The root document version disagrees with the resolved input.",
    );
  const digest = input.documents[at.documentId].rawDigest;
  if (!/^sha256:[0-9a-f]{64}$/.test(digest))
    ctx.invalid(at, "Expected a raw-byte SHA-256 digest.");
  ctx.indexRefs();

  const componentsAt = child(at, "components");
  const components = ctx.swagger ? {} : ctx.map(root.components, componentsAt);
  const schemasAt = ctx.swagger
    ? child(at, "definitions")
    : child(componentsAt, "schemas");
  const declared = ctx.map(
    ctx.swagger ? root.definitions : components.schemas,
    schemasAt,
  );
  for (const name of keys(declared)) schemas.edge(child(schemasAt, name));

  const schemesAt = ctx.swagger
    ? child(at, "securityDefinitions")
    : child(componentsAt, "securitySchemes");
  const schemes = securitySchemes(
    ctx,
    schemesAt,
    ctx.swagger ? root.securityDefinitions : components.securitySchemes,
  );
  const inherited =
    root.security === undefined
      ? []
      : securityRequirements(
          ctx,
          child(at, "security"),
          root.security,
          schemes,
        );
  if (
    root.webhooks !== undefined &&
    keys(ctx.object(root.webhooks, child(at, "webhooks"))).length > 0
  ) {
    ctx.warn(
      child(at, "webhooks"),
      "IR_UNSUPPORTED_OPERATION",
      "OpenAPI webhooks are deferred.",
    );
  }

  const pathsAt = child(at, "paths");
  const paths = ctx.jsonSchema
    ? ctx.map(root.paths, pathsAt)
    : ctx.object(root.paths, pathsAt);
  if (ctx.jsonSchema) schemas.checkDocumentDialect(root);
  const operations = new Map<string, SourceOperation>();
  const routeShapes = new Set<string>();
  for (const path of keys(paths)) {
    if (path.startsWith("x-")) continue;
    const pathAt = child(pathsAt, path);
    const { shape, names } = template(ctx, pathAt, path);
    if (routeShapes.has(shape))
      ctx.fail(
        pathAt,
        "IR_ROUTE_COLLISION",
        "Path templates have the same literal shape.",
      );
    routeShapes.add(shape);
    const { fields, deferred } = ctx.pathItem(pathAt);
    const pathParameterAt = fields.get("parameters");
    const pathParams =
      pathParameterAt === undefined
        ? new Map()
        : parameters(ctx, pathParameterAt, ctx.value(pathParameterAt));
    for (const [key, opAt] of fields) {
      if (["summary", "description", "servers", "parameters"].includes(key))
        continue;
      if (key === "trace") {
        ctx.warn(
          opAt,
          "IR_UNSUPPORTED_OPERATION",
          "TRACE is not supported by IR v1.",
        );
        continue;
      }
      const method =
        methods.get(key) ??
        ctx.invalid(opAt, "Unexpected Path Item field or method.");
      const id = operationIdentity(input.resourceId, method, path);
      const operation = ctx.object(ctx.value(opAt), opAt);
      const own = parameters(
        ctx,
        child(opAt, "parameters"),
        operation.parameters,
      );
      const effective = [...pathParams]
        .filter(([identity]) => !own.has(identity))
        .map(([, value]) => value);
      effective.push(...own.values());
      const transport = new Transport(ctx, schemas, root, opAt);
      if (deferred)
        transport.defer(
          "Combining operational Path Item fields across a reference is deferred.",
        );
      const params = transport.normalizeParams(effective, names);
      const request = transport.request(operation, effective);
      const responses = transport.responses(operation);
      const security =
        operation.security === undefined
          ? inherited.map((item) =>
              ordered(keys(item).map((name) => [name, [...item[name]]])),
            )
          : securityRequirements(
              ctx,
              child(opAt, "security"),
              operation.security,
              schemes,
            );
      if (
        operation.callbacks !== undefined &&
        keys(ctx.object(operation.callbacks, child(opAt, "callbacks"))).length >
          0
      ) {
        transport.defer("OpenAPI callbacks are deferred.");
      }
      transport.diagnose(id);
      const tags =
        operation.tags === undefined
          ? []
          : [
              ...new Set(ctx.strings(operation.tags, child(opAt, "tags"))),
            ].sort();
      const operationId = optionalText(ctx, operation, opAt, "operationId");
      operations.set(id, {
        id,
        method,
        path,
        ...(operationId === undefined ? {} : { operationId }),
        tags,
        ...(operation.deprecated === undefined
          ? {}
          : {
              deprecated: ctx.boolean(
                operation.deprecated,
                child(opAt, "deprecated"),
                false,
              ),
            }),
        origin: ctx.origin(opAt),
        parameters: params,
        ...(request === undefined ? {} : { request }),
        responses,
        security,
      });
    }
  }
  return {
    id: input.resourceId,
    resourceId: input.resourceId,
    kind: "openapi",
    version: input.dialect,
    documentDigest: digest,
    operations: ordered(operations),
    securitySchemes: schemes,
  };
}

export const normalize: Normalize = (input) => {
  const ctx = new Context(input);
  const schemas = new Schemas(ctx);
  try {
    const source = rootContract(ctx, schemas);
    const graph = schemas.finish();
    diagnoseParameterShapes(ctx, source, graph);
    const catalog = { sources: { [source.id]: source }, schemas: graph };
    return {
      ok: true,
      value: { catalog, operationFindings: ctx.sortedOperationFindings() },
      diagnostics: ctx.sortedDiagnostics(),
    };
  } catch (error) {
    if (!(error instanceof InvalidInput)) throw error;
    ctx.diagnostics.push(error.diagnostic);
    return { ok: false, diagnostics: ctx.sortedDiagnostics() };
  }
};
