import type {
  Media,
  Parameter,
  Response,
  SchemaNode,
  SourceContract,
  SourceOperation,
} from "@frontspan/core";
import type { Json } from "../internal/contracts.js";
import { child, Context, isArray, isObject, keys, ordered } from "./context.js";
import type { JsonObject, Location } from "./model.js";
import { Schemas } from "./schemas.js";

interface LocatedParameter {
  at: Location;
  value: JsonObject;
  name: string;
  where: Parameter["in"] | "body" | "formData";
  required: boolean;
}

type Request = NonNullable<SourceOperation["request"]>;
type Encoding = NonNullable<Media["encoding"]>[string];
const styleDefaults: Record<Parameter["in"], string> = {
  path: "simple",
  header: "simple",
  query: "form",
  cookie: "form",
};
function supportedSerialization(
  where: Parameter["in"],
  {
    style,
    explode,
    allowReserved,
  }: Pick<Parameter, "style" | "explode" | "allowReserved">,
): boolean {
  return (
    where !== "cookie" &&
    !allowReserved &&
    style === styleDefaults[where] &&
    (where === "query" || !explode)
  );
}

function literals(node: SchemaNode): readonly Json[] {
  return node.const === undefined ? (node.enum ?? []) : [node.const];
}

function unsupportedLiteralShape(
  values: readonly Json[],
  scalar: boolean,
): boolean {
  const nonScalar = (value: Json) =>
    value === null || isObject(value) || isArray(value);
  return (
    values.some(
      (value) =>
        value === null ||
        isObject(value) ||
        (isArray(value) && (scalar || value.some(nonScalar))),
    ) ||
    (values.some(isArray) && values.some((value) => !isArray(value)))
  );
}

function boundedShapes(
  schemas: Record<string, SchemaNode>,
): ReadonlySet<string> {
  const proven = new Set<string>();
  const dependents = new Map<string, { id: string; remaining: number }[]>();
  const whenBounded = (id: string, edges: readonly string[]) => {
    const inputs = new Set(edges);
    if (!inputs.size) return;
    const rule = { id, remaining: inputs.size };
    for (const edge of inputs) {
      const waiting = dependents.get(edge) ?? [];
      waiting.push(rule);
      dependents.set(edge, waiting);
    }
  };
  for (const node of Object.values(schemas)) {
    if (
      node.types?.length ||
      node.const !== undefined ||
      node.enum?.length ||
      node.booleanSchema === false
    ) {
      proven.add(node.id);
      continue;
    }
    // A conjunction needs one concrete bound; a union needs one in every branch.
    if (node.ref !== undefined) whenBounded(node.id, [node.ref]);
    for (const edge of node.allOf ?? []) whenBounded(node.id, [edge]);
    whenBounded(node.id, node.anyOf ?? []);
    whenBounded(node.id, node.oneOf ?? []);
  }
  // Iterating the growing set propagates bounds without recursion. A bare cycle
  // cannot prove its own bound.
  for (const edge of proven) {
    for (const rule of dependents.get(edge) ?? []) {
      if (--rule.remaining === 0) proven.add(rule.id);
    }
  }
  return proven;
}

export function diagnoseParameterShapes(
  ctx: Context,
  source: SourceContract,
  schemas: Record<string, SchemaNode>,
): void {
  const checked = new Map<string, boolean>();
  const bounded = boundedShapes(schemas);
  const incompatible = (schema: string, scalar: boolean): boolean => {
    const identity = JSON.stringify([schema, scalar]);
    const previous = checked.get(identity);
    if (previous !== undefined) return previous;
    if (!bounded.has(schema)) return true;
    const seen = new Set<string>();
    const pending = [{ id: schema, scalar }];
    let topLevelArray = false;
    let topLevelScalar = false;
    for (let i = 0; i < pending.length; i++) {
      const next = pending[i];
      const key = JSON.stringify([next.id, next.scalar]);
      if (seen.has(key)) continue;
      seen.add(key);
      const node = schemas[next.id];
      const isArray =
        node.types?.includes("array") ||
        node.items !== undefined ||
        node.prefixItems !== undefined;
      const values = literals(node);
      if (!next.scalar) {
        // A query value has the same encoding for a scalar and a one-element array.
        topLevelArray ||= isArray || values.some(Array.isArray);
        topLevelScalar ||=
          (node.types?.some((type) => type !== "array") ?? false) ||
          values.some((value) => !Array.isArray(value));
      }
      if (
        (topLevelArray && topLevelScalar) ||
        node.types?.includes("object") ||
        node.types?.includes("null") ||
        node.properties !== undefined ||
        unsupportedLiteralShape(values, next.scalar) ||
        (isArray &&
          (next.scalar ||
            !node.items ||
            !bounded.has(node.items) ||
            (node.types?.length ?? 0) > 1))
      ) {
        checked.set(identity, true);
        return true;
      }
      if (node.items !== undefined)
        pending.push({ id: node.items, scalar: true });
      if (node.ref !== undefined)
        pending.push({ id: node.ref, scalar: next.scalar });
      for (const edge of [
        ...(node.allOf ?? []),
        ...(node.anyOf ?? []),
        ...(node.oneOf ?? []),
      ]) {
        pending.push({ id: edge, scalar: next.scalar });
      }
    }
    checked.set(identity, false);
    return false;
  };
  for (const operation of Object.values(source.operations)) {
    if (
      operation.parameters.some(
        (parameter) =>
          supportedSerialization(parameter.in, parameter) &&
          incompatible(parameter.schema, parameter.in !== "query"),
      )
    ) {
      ctx.warnOperation(
        operation.id,
        operation.origin,
        "A parameter schema does not establish a supported scalar or query-array HTTP v1 shape.",
      );
    }
  }
}
const headerToken = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

export function parameters(
  ctx: Context,
  at: Location,
  raw: Json | undefined,
): Map<string, LocatedParameter> {
  const result = new Map<string, LocatedParameter>();
  if (raw === undefined) return result;
  ctx.array(raw, at).forEach((_, index) => {
    const entry = child(at, index);
    const [location, value] = ctx.referenceObject(entry);
    const name = ctx.text(value.name, child(location, "name"));
    const where = value.in;
    if (
      where !== "path" &&
      where !== "query" &&
      where !== "header" &&
      where !== "cookie" &&
      where !== "body" &&
      where !== "formData"
    ) {
      ctx.invalid(child(location, "in"), "Invalid parameter location.");
    }
    if (
      (ctx.swagger && where === "cookie") ||
      (!ctx.swagger && (where === "body" || where === "formData"))
    ) {
      ctx.invalid(
        child(location, "in"),
        "Invalid parameter location for this dialect.",
      );
    }
    if (!name || (where === "header" && !headerToken.test(name)))
      ctx.invalid(child(location, "name"), "Invalid parameter name.");
    const identity = JSON.stringify([
      where,
      where === "header" ? name.toLowerCase() : name,
    ]);
    if (result.has(identity))
      ctx.fail(
        entry,
        "IR_PARAMETER_COLLISION",
        "Duplicate parameter identity within one scope.",
      );
    const required = ctx.boolean(
      value.required,
      child(location, "required"),
      false,
    );
    if (where === "path" && !required)
      ctx.invalid(location, "A path parameter must be required.");
    validateParameterDeclaration(ctx, location, value, where);
    result.set(identity, { at: location, value, name, where, required });
  });
  return result;
}

function validateParameterDeclaration(
  ctx: Context,
  at: Location,
  value: JsonObject,
  where: LocatedParameter["where"],
): void {
  const schema = (raw: Json | undefined, location: Location) => {
    if (!ctx.jsonSchema || typeof raw !== "boolean") ctx.object(raw, location);
  };
  if (ctx.swagger) {
    if (where === "body") {
      schema(value.schema, child(at, "schema"));
      return;
    }
    const type = ctx.text(value.type, child(at, "type"));
    if (type === "array") schema(value.items, child(at, "items"));
    return;
  }
  if ((value.schema === undefined) === (value.content === undefined)) {
    ctx.invalid(at, "A parameter requires exactly one of schema or content.");
  }
  if (value.schema !== undefined) {
    schema(value.schema, child(at, "schema"));
    return;
  }
  const contentAt = child(at, "content");
  const content = ctx.object(value.content, contentAt);
  const mediaTypes = keys(content);
  if (mediaTypes.length !== 1)
    ctx.invalid(
      contentAt,
      "A parameter content object must have exactly one media type.",
    );
  const mediaAt = child(contentAt, mediaTypes[0]);
  const medium = ctx.object(content[mediaTypes[0]], mediaAt);
  if (medium.schema !== undefined)
    schema(medium.schema, child(mediaAt, "schema"));
}

export class Transport {
  private readonly unsupported = new Set<string>();

  constructor(
    private readonly ctx: Context,
    private readonly schemas: Schemas,
    private readonly root: JsonObject,
    private readonly at: Location,
  ) {}

  defer(message: string): void {
    this.unsupported.add(message);
  }

  diagnose(operationId: string): void {
    for (const message of this.unsupported)
      this.ctx.warnOperation(operationId, this.ctx.origin(this.at), message);
  }

  normalizeParams(
    effective: LocatedParameter[],
    template: ReadonlySet<string>,
  ): Parameter[] {
    const { ctx } = this;
    const result: Parameter[] = [];
    const missing = new Set(template);
    for (const parameter of effective) {
      const { at, name, value, where, required } = parameter;
      if (where === "body" || where === "formData") continue;
      if (where === "path" && !missing.delete(name))
        ctx.invalid(at, "A path parameter does not match the path template.");
      if (
        where === "header" &&
        /^(accept|content-type|authorization)$/i.test(name) &&
        !ctx.swagger
      ) {
        this.defer(
          "A reserved header parameter is not usable as an ordinary parameter.",
        );
      }
      const schema = ctx.swagger
        ? this.legacySchema(at, value)
        : this.componentSchema(at, value);
      const serialization = ctx.swagger
        ? this.legacySerialization(at, where, value)
        : this.serialization(at, where, value);
      if (schema === undefined) continue; // A media-only parameter was diagnosed; never invent a schema.
      result.push({
        name,
        in: where,
        required,
        schema,
        ...serialization,
        origin: ctx.origin(at),
      });
    }
    if (missing.size > 0)
      ctx.invalid(
        this.at,
        "The operation is missing a parameter for its path template.",
      );
    return result;
  }

  request(
    operation: JsonObject,
    effective: LocatedParameter[],
  ): Request | undefined {
    const { ctx } = this;
    if (ctx.swagger) {
      const bodies = effective.filter(
        (parameter) => parameter.where === "body",
      );
      const form = effective.filter(
        (parameter) => parameter.where === "formData",
      );
      if (bodies.length > 1 || (bodies.length > 0 && form.length > 0)) {
        ctx.fail(
          this.at,
          "IR_REQUEST_COLLISION",
          "Swagger has multiple incompatible body declarations.",
        );
      }
      if (form.length > 0) {
        this.defer(
          "Swagger formData and collection encodings are not representable as an ordinary request schema.",
        );
        for (const field of form) this.legacySchema(field.at, field.value);
        return {
          required: form.some((field) => field.required),
          media: this.legacyMedia(operation, "consumes"),
        };
      }
      if (bodies.length === 0) return;
      const [{ at, value, required }] = bodies;
      const schemaAt = child(at, "schema");
      if (value.schema === undefined)
        ctx.invalid(schemaAt, "Expected a body parameter schema.");
      return {
        required,
        media: this.legacyMedia(
          operation,
          "consumes",
          this.schemas.edge(schemaAt),
        ),
      };
    }
    if (operation.requestBody === undefined) return;
    const [at, body] = ctx.referenceObject(child(this.at, "requestBody"));
    const contentAt = child(at, "content");
    const media = this.media(
      contentAt,
      ctx.object(body.content, contentAt),
      "request",
    );
    if (media.length === 0)
      ctx.invalid(
        contentAt,
        "A request body requires at least one media type.",
      );
    return {
      required: ctx.boolean(body.required, child(at, "required"), false),
      media,
    };
  }

  responses(operation: JsonObject): Response[] {
    const { ctx } = this;
    const at = child(this.at, "responses");
    if (ctx.jsonSchema && operation.responses === undefined) {
      this.defer("The operation has no declared response contract.");
      return [];
    }
    const responses = ctx.object(operation.responses, at);
    const statuses = keys(responses).filter((key) => !key.startsWith("x-"));
    if (statuses.length === 0)
      ctx.invalid(at, "An operation requires at least one response.");
    const rank = (status: string) =>
      status === "default" ? 2 : status.endsWith("XX") ? 1 : 0;
    statuses.sort((a, b) => rank(a) - rank(b));
    return statuses.map((status) => {
      const entry = child(at, status);
      if (
        status !== "default" &&
        !/^[1-5][0-9]{2}$/.test(status) &&
        (ctx.swagger || !/^[1-5]XX$/.test(status))
      ) {
        ctx.invalid(entry, "Invalid response status for this dialect.");
      }
      const [location, response] = ctx.referenceObject(entry);
      ctx.text(response.description, child(location, "description"));
      const content = child(location, "content");
      const media = ctx.swagger
        ? response.schema === undefined
          ? []
          : this.legacyMedia(
              operation,
              "produces",
              this.schemas.edge(child(location, "schema")),
            )
        : this.media(content, ctx.map(response.content, content), "response");
      if (
        Object.keys(ctx.map(response.links, child(location, "links"))).length >
        0
      )
        this.defer("OpenAPI response links are deferred.");
      const headerAt = child(location, "headers");
      const declarations = ctx.map(response.headers, headerAt);
      const seen = new Set<string>();
      const headers = new Map<string, string>();
      for (const name of keys(declarations)) {
        const header = child(headerAt, name);
        if (!headerToken.test(name))
          ctx.invalid(header, "Invalid response header name.");
        const identity = name.toLowerCase();
        if (seen.has(identity))
          ctx.fail(
            header,
            "IR_HEADER_COLLISION",
            "Response headers have the same case-insensitive name.",
          );
        seen.add(identity);
        const [target, declared] = ctx.referenceObject(header);
        if (
          !ctx.swagger &&
          ctx.boolean(declared.required, child(target, "required"), false)
        ) {
          this.defer(
            "Response header requiredness is not represented by IR v1.",
          );
        }
        const schema = ctx.swagger
          ? this.legacySchema(target, declared)
          : this.componentSchema(target, declared);
        if (schema !== undefined) headers.set(name, schema);
        const style = ctx.swagger
          ? this.legacySerialization(target, "header", declared)
          : this.serialization(target, "header", declared);
        if (style.style !== "simple" || style.explode)
          this.defer(
            "Non-default response header serialization is not represented by IR v1.",
          );
      }
      return { status, media, headers: ordered(headers) };
    });
  }

  private componentSchema(at: Location, value: JsonObject): string | undefined {
    const { ctx } = this;
    const schema = child(at, "schema");
    const content = child(at, "content");
    if (value.schema !== undefined) {
      if (value.content !== undefined)
        ctx.invalid(at, "Schema and content cannot both describe this value.");
      return this.schemas.edge(schema);
    }
    const media = this.media(
      content,
      ctx.object(value.content, content),
      "parameter",
    );
    if (media.length !== 1)
      ctx.invalid(
        content,
        "A parameter or header content object must have exactly one media type.",
      );
    this.defer(
      "Content-based parameter or header serialization is not represented by IR v1.",
    );
    return media[0].schema;
  }

  private legacySchema(at: Location, value: JsonObject): string {
    this.ctx.text(value.type, child(at, "type"));
    if (value.type === "array" && value.items === undefined)
      this.ctx.invalid(at, "A Swagger array requires an items schema.");
    return this.schemas.legacyEdge(at, value);
  }

  private serialization(
    at: Location,
    where: Parameter["in"],
    value: JsonObject,
  ): Pick<Parameter, "style" | "explode" | "allowReserved"> {
    const { ctx } = this;
    const style =
      value.style === undefined
        ? styleDefaults[where]
        : ctx.text(value.style, child(at, "style"));
    const explode = ctx.boolean(
      value.explode,
      child(at, "explode"),
      style === "form",
    );
    const allowReserved = ctx.boolean(
      value.allowReserved,
      child(at, "allowReserved"),
      false,
    );
    if (!supportedSerialization(where, { style, explode, allowReserved })) {
      this.defer("A parameter or header uses unsupported serialization.");
    }
    if (
      ctx.boolean(value.allowEmptyValue, child(at, "allowEmptyValue"), false)
    ) {
      this.defer(
        "Empty-value parameter semantics are not represented by IR v1.",
      );
    }
    return { style, explode, allowReserved };
  }

  private legacySerialization(
    at: Location,
    where: Parameter["in"],
    value: JsonObject,
  ): Pick<Parameter, "style" | "explode" | "allowReserved"> {
    if (
      this.ctx.boolean(
        value.allowEmptyValue,
        child(at, "allowEmptyValue"),
        false,
      )
    )
      this.defer(
        "Empty-value parameter semantics are not represented by IR v1.",
      );
    const style = styleDefaults[where];
    if (value.type !== "array")
      return { style, explode: false, allowReserved: false };
    const location = child(at, "collectionFormat");
    const format =
      value.collectionFormat === undefined
        ? "csv"
        : this.ctx.text(value.collectionFormat, location);
    if (format === "csv")
      return { style, explode: false, allowReserved: false };
    if (where === "query") {
      if (format === "multi")
        return { style: "form", explode: true, allowReserved: false };
      if (format === "ssv" || format === "pipes") {
        this.defer(
          "Swagger array collection serialization is unsupported by HTTP v1.",
        );
        return {
          style: format === "ssv" ? "spaceDelimited" : "pipeDelimited",
          explode: false,
          allowReserved: false,
        };
      }
    }
    this.defer("Swagger array collection serialization is unsupported.");
    return { style: format, explode: false, allowReserved: false };
  }

  private media(
    at: Location,
    content: JsonObject,
    kind: "request" | "response" | "parameter",
  ): Media[] {
    const seen = new Set<string>();
    return keys(content).map((contentType) => {
      const entry = child(at, contentType);
      this.medium(seen, entry, contentType);
      const value = this.ctx.object(content[contentType], entry);
      const media: Media = { contentType };
      if (value.schema !== undefined)
        media.schema = this.schemas.edge(child(entry, "schema"));
      if (value.encoding !== undefined) {
        const encodingAt = child(entry, "encoding");
        if (
          kind !== "request" ||
          !/^(multipart\/form-data|application\/x-www-form-urlencoded)(?:;|$)/i.test(
            contentType,
          )
        ) {
          this.defer(
            "Media encoding is only represented for form or multipart request bodies.",
          );
        }
        media.encoding = this.encoding(
          encodingAt,
          this.ctx.object(value.encoding, encodingAt),
        );
      }
      return media;
    });
  }

  private encoding(
    at: Location,
    encodings: JsonObject,
  ): Record<string, Encoding> {
    const { ctx } = this;
    return ordered(
      keys(encodings).map((property): [string, Encoding] => {
        const entry = child(at, property);
        const value = ctx.object(encodings[property], entry);
        const encoding: Encoding = {};
        if (value.contentType !== undefined)
          encoding.contentType = ctx.text(
            value.contentType,
            child(entry, "contentType"),
          );
        if (value.style !== undefined)
          encoding.style = ctx.text(value.style, child(entry, "style"));
        if (value.explode !== undefined)
          encoding.explode = ctx.boolean(
            value.explode,
            child(entry, "explode"),
            false,
          );
        if (
          ctx.boolean(
            value.allowReserved,
            child(entry, "allowReserved"),
            false,
          ) ||
          Object.keys(ctx.map(value.headers, child(entry, "headers"))).length >
            0 ||
          (encoding.style !== undefined &&
            encoding.style !== styleDefaults.query)
        ) {
          this.defer(
            "A media encoding contains unsupported serialization or part headers.",
          );
        }
        return [property, encoding];
      }),
    );
  }

  private legacyMedia(
    operation: JsonObject,
    key: "consumes" | "produces",
    schema?: string,
  ): Media[] {
    const { ctx } = this;
    const inherited = operation[key] === undefined;
    const at = child(inherited ? ctx.root : this.at, key);
    const raw = inherited ? this.root[key] : operation[key];
    const media = raw === undefined ? [] : ctx.strings(raw, at);
    if (media.length === 0)
      this.defer(
        "Swagger declares a body without a media type; no media default was inferred.",
      );
    const seen = new Set<string>();
    return media.map((contentType, i) => {
      this.medium(seen, child(at, i), contentType);
      return { contentType, ...(schema === undefined ? {} : { schema }) };
    });
  }

  private medium(seen: Set<string>, at: Location, contentType: string): void {
    const semicolon = contentType.indexOf(";");
    const base = (semicolon < 0 ? contentType : contentType.slice(0, semicolon))
      .trim()
      .toLowerCase();
    const tokens = base.split("/");
    if (tokens.length !== 2 || tokens.some((part) => !headerToken.test(part))) {
      this.ctx.invalid(at, "Invalid media type or range.");
    }
    const params = new Map<string, string>();
    let rest = semicolon < 0 ? "" : contentType.slice(semicolon);
    while (rest) {
      const entry =
        /^[ \t]*;[ \t]*([^=;\s]+)[ \t]*=[ \t]*(?:("(?:[^"\\\r\n]|\\[^\r\n])*")|([^;\s]+))[ \t]*/.exec(
          rest,
        );
      if (
        !entry ||
        !headerToken.test(entry[1]) ||
        (entry[3] !== undefined && !headerToken.test(entry[3]))
      ) {
        this.ctx.invalid(at, "Invalid media type parameter.");
      }
      const name = entry[1].toLowerCase();
      const value =
        entry[2] === undefined
          ? entry[3]
          : entry[2].slice(1, -1).replaceAll(/\\(.)/gu, "$1");
      if (params.has(name))
        this.ctx.fail(
          at,
          "IR_MEDIA_COLLISION",
          "A media parameter name is repeated.",
        );
      params.set(name, name === "charset" ? value.toLowerCase() : value);
      rest = rest.slice(entry[0].length);
    }
    const identity = JSON.stringify([base, ordered(params)]);
    if (seen.has(identity))
      this.ctx.fail(
        at,
        "IR_MEDIA_COLLISION",
        "Multiple media declarations have the same content type.",
      );
    seen.add(identity);
    if (base === "text/event-stream")
      this.defer("Event stream response semantics are deferred.");
  }
}
