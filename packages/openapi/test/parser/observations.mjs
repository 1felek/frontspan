import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { canonical, digest, isRecord, limits, methods } from "./admission.mjs";
import { validateProjected } from "./projection.mjs";

// Test-only projection of the common catalog/order subset, not a normalizer or an IR.
export function catalogView(doc) {
  const v2 = doc.swagger === "2.0";
  const schema = (value) =>
    typeof value?.$ref === "string"
      ? {
          ...value,
          $ref: value.$ref.replace(
            /^#\/(?:definitions|components\/schemas)\//u,
            "model:",
          ),
        }
      : value;
  function projectSchemas(value) {
    if (Array.isArray(value)) return value.map(projectSchemas);
    if (!isRecord(value)) return value;
    return Object.fromEntries(
      Object.entries(schema(value)).map(([key, child]) => [
        key,
        projectSchemas(child),
      ]),
    );
  }
  const media = (content) =>
    Object.fromEntries(
      Object.entries(content ?? {}).map(([key, child]) => [
        key,
        schema(child.schema),
      ]),
    );
  const operations = {};
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const [method, op] of Object.entries(item)) {
      if (!methods.has(method)) continue;
      const parameters = [...(item.parameters ?? []), ...(op.parameters ?? [])];
      const body = parameters.find((p) => p.in === "body");
      operations[`${method.toUpperCase()} ${path}`] = {
        operationId: op.operationId,
        tags: op.tags,
        security: op.security ?? doc.security,
        parameters: parameters
          .filter((p) => p.in !== "body")
          .map((p) => ({
            name: p.name,
            in: p.in,
            required: p.required,
            schema: v2 ? { type: p.type } : p.schema,
          })),
        request: v2
          ? body && {
              required: body.required,
              media: Object.fromEntries(
                (op.consumes ?? doc.consumes).map((type) => [
                  type,
                  schema(body.schema),
                ]),
              ),
            }
          : op.requestBody && {
              required: op.requestBody.required,
              media: media(op.requestBody.content),
            },
        responses: Object.fromEntries(
          Object.entries(op.responses).map(([status, response]) => [
            status,
            {
              description: response.description,
              media:
                v2 && response.schema
                  ? Object.fromEntries(
                      (op.produces ?? doc.produces).map((type) => [
                        type,
                        schema(response.schema),
                      ]),
                    )
                  : media(response.content),
              headers: Object.fromEntries(
                Object.entries(response.headers ?? {}).map(([name, header]) => [
                  name,
                  v2 ? { type: header.type } : header.schema,
                ]),
              ),
            },
          ]),
        ),
      };
    }
  }
  return {
    operations,
    security: doc.security,
    schemes: v2 ? doc.securityDefinitions : doc.components.securitySchemes,
    models: projectSchemas(v2 ? doc.definitions : doc.components.schemas),
  };
}

export function assertCatalog(view) {
  assert.deepEqual(Object.keys(view.operations).sort(), [
    "GET /catalog/items/{itemId}",
    "GET /internal/audit",
    "POST /orders",
  ]);
  const get = view.operations["GET /catalog/items/{itemId}"];
  const post = view.operations["POST /orders"];
  assert.deepEqual(get.security, []);
  assert.equal(canonical(post.security), canonical([{ CatalogKey: [] }]));
  assert.equal(
    canonical(get.parameters),
    canonical([
      {
        name: "itemId",
        in: "path",
        required: true,
        schema: { type: "string" },
      },
    ]),
  );
  assert.equal(
    get.responses[200].media["application/json"].$ref,
    "model:CatalogItem",
  );
  assert.equal(get.responses[200].headers["X-Trace"].type, "string");
  assert.equal(
    get.responses[404].media["application/json"].$ref,
    "model:Problem",
  );
  assert.equal(
    post.request.media["application/json"].$ref,
    "model:OrderRequest",
  );
  assert.equal(post.request.required, true);
  assert.equal(
    post.responses[201].media["application/json"].$ref,
    "model:Order",
  );
  assert.equal(
    post.responses[400].media["application/json"].$ref,
    "model:Problem",
  );
  assert.equal(
    view.models.Category.properties.children.items.$ref,
    "model:Category",
  );
  assert.equal(
    view.models.Category.properties.featured.$ref,
    "model:CatalogItem",
  );
  assert.equal(
    view.models.CatalogItem.properties.category.$ref,
    "model:Category",
  );
  assert.equal(view.models.Order.properties.item.$ref, "model:CatalogItem");
}

function shape(root) {
  if (root === undefined) return null;
  let nodes = 0,
    refs = 0,
    shared = 0,
    cycles = 0,
    truncated = false;
  const seen = new WeakSet(),
    active = new WeakSet();
  function visit(value, depth) {
    if (truncated) return;
    if (depth > limits.depth + 1 || ++nodes > limits.nodes) {
      truncated = true;
      return;
    }
    if (value === null || typeof value !== "object") return;
    if (active.has(value)) {
      cycles++;
      return;
    }
    if (seen.has(value)) {
      shared++;
      return;
    }
    active.add(value);
    seen.add(value);
    if (Object.hasOwn(value, "$ref")) refs++;
    for (const child of Object.values(value)) visit(child, depth + 1);
    active.delete(value);
  }
  visit(root, 0);
  return { refs, shared, cycles, truncated };
}

export function summarizeDiagnostics(errors = []) {
  const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  // Error text here is evidence from synthetic probes only. No stack traces, absolute cwd or snippets.
  const entries = errors
    .slice(0, limits.diagnostics)
    .map((e) => ({
      code: e.code ?? e.keyword ?? e.name ?? "VALIDATION",
      pointer: e.instancePath ?? e.path ?? "",
      message: String(e.message ?? "validation error")
        .split("\n", 1)[0]
        .slice(0, 240),
    }))
    .sort((a, b) => compare(canonical(a), canonical(b)));
  return {
    count: errors.length,
    truncated: errors.length > limits.diagnostics,
    entries,
  };
}

// Ref-parser's two registered file/HTTP resolvers and all four text/binary parsers are off.
// validate() may still dereference in-document non-circular refs on a private clone.
export const swaggerOptions = {
  parse: { json: false, yaml: false, text: false, binary: false },
  resolve: { external: false, file: false, http: false },
  dereference: { circular: false, mergeKeys: false },
  mutateInputSchema: false,
};

// Preserve the caller's JSON record prototypes (the supplied strict parser uses null prototypes).
function cloneJson(value) {
  if (Array.isArray(value)) return value.map(cloneJson);
  if (!isRecord(value)) return value;
  const clone = Object.create(Object.getPrototypeOf(value));
  for (const [key, child] of Object.entries(value))
    clone[key] = cloneJson(child);
  return clone;
}

function scalarResult(outcome, matchesSource) {
  const schemaShape = shape(outcome.schema);
  return {
    ok: outcome.valid,
    reportedVersion: outcome.version ?? null,
    diagnostics: summarizeDiagnostics(outcome.errors),
    schemaShape,
    schemaMatchesSource:
      schemaShape &&
      !schemaShape.cycles &&
      !schemaShape.shared &&
      !schemaShape.truncated
        ? matchesSource(outcome.schema)
        : null,
    returnedInfoVersion: outcome.specification?.info?.version ?? null,
  };
}

export function observeProjectedValidation(document, validate) {
  // Unlike the canonical digest, this comparison distinguishes -0 from 0.
  const matchesSource = (value) =>
    isDeepStrictEqual(value, document, { skipPrototype: true });
  return validateProjected(document, (input) => {
    assert(matchesSource(input), "projection changed source JSON values");
    const outcome = validate(input);
    return {
      ...scalarResult(outcome, matchesSource),
      inputUnchanged: matchesSource(input),
    };
  });
}

export async function compareCandidates(
  document,
  packages,
  { projected = true } = {},
) {
  const original = canonical(document);
  async function run(call, kind) {
    const input = cloneJson(document);
    let result;
    try {
      const outcome = await call(input);
      if (kind === "scalar") {
        result = scalarResult(
          outcome,
          (schema) => canonical(schema) === original,
        );
      } else {
        const schemaShape = shape(outcome);
        result = {
          ok: true,
          reportedVersion: outcome.openapi ?? outcome.swagger,
          diagnostics: summarizeDiagnostics(),
          schemaShape,
          schemaMatchesSource:
            !schemaShape.cycles && !schemaShape.shared && !schemaShape.truncated
              ? canonical(outcome) === original
              : null,
        };
      }
    } catch (error) {
      result = {
        ok: false,
        diagnostics: summarizeDiagnostics(
          error.details?.length ? error.details : [error],
        ),
      };
    }
    return { ...result, inputUnchanged: canonical(input) === original };
  }
  return {
    // Independent trials, not successive attempts to accept a rejected document.
    scalarValidator: await run(
      (input) => packages.validator.validate(input),
      "scalar",
    ),
    ...(projected && {
      scalarProjectedValidator: observeProjectedValidation(document, (input) =>
        packages.validator.validate(input),
      ),
    }),
    scalarParser: await run(
      (input) => packages.scalar.validate(input),
      "scalar",
    ),
    swaggerParse: await run(
      (input) => packages.swagger.parse(input, swaggerOptions),
      "swagger",
    ),
    swaggerValidate: await run(
      (input) => packages.swagger.validate(input, swaggerOptions),
      "swagger",
    ),
  };
}

export function conversion(source, scalar) {
  const input = cloneJson(source);
  const baseline = canonical(input);
  const originalOp = source.paths["/documents"].post;
  const multipart = "multipart/form-data";
  const binary = "application/octet-stream";
  const project = (value) => {
    const op = value.paths["/documents"].post;
    const upload = op.requestBody.content[multipart];
    return {
      version: value.openapi,
      labels: upload.schema.properties.labels,
      encoding: upload.encoding?.labels ?? null,
      requiredFields: upload.schema.required,
      file: upload.schema.properties.document,
      responseFile: op.responses[200].content[binary].schema,
      optionalNote: value.components?.schemas?.OptionalNote ?? null,
    };
  };
  const threeZero = scalar.upgradeFromTwoToThree(cloneJson(source));
  const threeOne = scalar.upgrade(input).specification;
  return {
    original: {
      version: source.swagger,
      requestMedia: originalOp.consumes,
      responseMedia: originalOp.produces,
      parameters: originalOp.parameters,
      responseFile: originalOp.responses[200].schema,
      optionalNote: source.definitions?.OptionalNote ?? null,
    },
    threeZero: project(threeZero),
    threeOne: project(threeOne),
    inputUnchanged: canonical(input) === baseline,
    originalDigest: digest(baseline),
  };
}
