import {
  canonical,
  child,
  Context,
  isObject,
  keys,
  ordered,
} from "./context.js";
import type { SchemaNode } from "@frontspan/core";
import { schemaIdentity, type Json } from "../internal/contracts.js";
import type { JsonObject, Location } from "./model.js";

type SchemaType = NonNullable<SchemaNode["types"]>[number];

const types: readonly SchemaType[] = [
  "array",
  "boolean",
  "integer",
  "null",
  "number",
  "object",
  "string",
];
const nonnegative = [
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
] as const;
const numeric = ["minimum", "maximum", "multipleOf"] as const;
const compositions = ["allOf", "anyOf", "oneOf", "prefixItems"] as const;
const descriptions = ["title", "description", "format"] as const;
const flags = ["readOnly", "writeOnly"] as const;
const modeled = new Set([
  "$ref",
  "type",
  "enum",
  "const",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "discriminator",
  "pattern",
  "uniqueItems",
  "exclusiveMinimum",
  "exclusiveMaximum",
  ...nonnegative,
  ...numeric,
  ...compositions,
  ...descriptions,
  ...flags,
]);
const annotations = new Set([
  "$comment",
  "default",
  "deprecated",
  "example",
  "examples",
  "externalDocs",
  "xml",
]);
const supportedDialects = new Set([
  "https://spec.openapis.org/oas/3.1/dialect/base",
  "https://json-schema.org/draft/2020-12/schema",
]);
const legacy = new Set([
  "type",
  "format",
  "description",
  "enum",
  "items",
  "default",
  "pattern",
  "uniqueItems",
  "x-nullable",
  "exclusiveMinimum",
  "exclusiveMaximum",
  ...numeric,
  ...nonnegative,
]);

function schemaParent(at: Location): Location | undefined {
  if (/^\/components\/schemas\/[^/]*$/.test(at.pointer)) return;
  // Skip schema-keyed maps (a user-defined field can itself be named `$schema`).
  const parent =
    /^(.*)\/(?:properties|patternProperties|dependentSchemas|definitions|\$defs|allOf|anyOf|oneOf|prefixItems)\/[^/]*$/.exec(
      at.pointer,
    ) ??
    /^(.*)\/(?:items|additionalProperties|contains|propertyNames|not|if|then|else|unevaluatedItems|unevaluatedProperties)$/.exec(
      at.pointer,
    );
  if (!parent) return;
  return {
    documentId: at.documentId,
    pointer: parent[1] === "" ? "" : `/${parent[1].slice(1)}`,
  };
}

function componentName({ pointer }: Location): string | undefined {
  const match = /^(?:\/components\/schemas|\/definitions)\/([^/]+)$/.exec(
    pointer,
  );
  return match?.[1].replaceAll("~1", "/").replaceAll("~0", "~");
}

export class Schemas {
  private readonly queued = new Set<string>();
  private readonly pending: {
    id: string;
    at: Location;
    inline?: JsonObject;
  }[] = [];
  private readonly nodes = new Map<string, SchemaNode>();
  private readonly referenceAliases = new Set<string>();
  private readonly discriminators: {
    node: SchemaNode;
    at: Location;
    branches: string[];
  }[] = [];

  constructor(private readonly ctx: Context) {}

  checkDocumentDialect(root: JsonObject): void {
    const at = child(this.ctx.root, "jsonSchemaDialect");
    if (
      root.jsonSchemaDialect !== undefined &&
      !supportedDialects.has(this.ctx.text(root.jsonSchemaDialect, at))
    ) {
      this.ctx.warn(
        at,
        "IR_UNSUPPORTED_KEYWORD",
        "A non-default document schema dialect is deferred.",
      );
    }
  }

  edge(at: Location, inline?: JsonObject): string {
    const id = schemaIdentity(
      this.ctx.input.resourceId,
      at.documentId,
      at.pointer,
    );
    if (!this.queued.has(id)) {
      this.queued.add(id);
      this.pending.push({ id, at, inline });
    }
    return id;
  }

  legacyEdge(at: Location, value: JsonObject): string {
    return this.edge(
      at,
      ordered(
        keys(value)
          .filter((key) => legacy.has(key))
          .map((key) => [key, value[key]]),
      ),
    );
  }

  finish(): Record<string, SchemaNode> {
    for (let i = 0; i < this.pending.length; i++) {
      const { id, at, inline } = this.pending[i];
      this.nodes.set(id, this.node(id, at, inline ?? this.ctx.value(at)));
    }
    for (const { node, at, branches } of this.discriminators) {
      this.validateDiscriminator(node, at, branches);
    }
    return ordered(this.nodes);
  }

  private unsupported(node: SchemaNode, at: Location, message: string): void {
    (node.unsupported ??= []).push(at.pointer);
    this.ctx.warn(at, "IR_UNSUPPORTED_KEYWORD", message, node.id);
  }

  private deferredDialect(at: Location, raw: Json): Location | undefined {
    const documentAt: Location = { documentId: at.documentId, pointer: "" };
    while (at.pointer !== "") {
      if (isObject(raw) && Object.hasOwn(raw, "$schema")) {
        const location = child(at, "$schema");
        return supportedDialects.has(this.ctx.text(raw.$schema, location))
          ? undefined
          : location;
      }
      const parent = schemaParent(at);
      if (!parent) break;
      at = parent;
      raw = this.ctx.value(at);
    }
    const document = this.ctx.value(documentAt);
    if (!isObject(document)) return;
    const openapi =
      typeof document.openapi === "string" &&
      /^3\.1\.\d+$/.test(document.openapi);
    const key = openapi ? "jsonSchemaDialect" : "$schema";
    if (Object.hasOwn(document, key)) {
      const location = child(documentAt, key);
      return supportedDialects.has(this.ctx.text(document[key], location))
        ? undefined
        : location;
    }
  }

  private node(id: string, at: Location, raw: Json): SchemaNode {
    const { ctx } = this;
    const node: SchemaNode = { id, origin: ctx.origin(at) };
    if (ctx.jsonSchema) {
      const dialect = this.deferredDialect(at, raw);
      if (dialect) {
        // Do not interpret assertions from a vocabulary we don't support.
        this.unsupported(node, dialect, "A schema uses a deferred dialect.");
        return node;
      }
    }
    if (typeof raw === "boolean" && ctx.jsonSchema)
      return { ...node, booleanSchema: raw };
    const schema = ctx.object(raw, at);

    if (Object.hasOwn(schema, "$ref")) {
      ctx.text(schema.$ref, child(at, "$ref"));
      if (!ctx.jsonSchema && keys(schema).some((key) => key !== "$ref")) {
        ctx.fail(
          at,
          "IR_REFERENCE_SIBLINGS",
          "Schema reference siblings are unsupported in this dialect.",
        );
      }
      node.ref = this.edge(ctx.requireTarget(child(at, "$ref")));
      if (Object.keys(schema).length === 1) this.referenceAliases.add(id);
    }

    const nullableKey = ctx.swagger ? "x-nullable" : "nullable";
    const nullable =
      !ctx.jsonSchema &&
      ctx.boolean(schema[nullableKey], child(at, nullableKey), false);
    if (
      !ctx.jsonSchema &&
      !ctx.swagger &&
      schema.type === "array" &&
      schema.items === undefined
    ) {
      ctx.invalid(
        child(at, "items"),
        "An array requires an items schema in this dialect.",
      );
    }
    if (schema.type !== undefined) {
      const location = child(at, "type");
      const list =
        ctx.jsonSchema && Array.isArray(schema.type)
          ? ctx.strings(schema.type, location)
          : [ctx.text(schema.type, location)];
      if (list.length === 0 || new Set(list).size !== list.length)
        ctx.invalid(location, "Schema types must be nonempty and unique.");
      node.types = list.map((type) => {
        if (type === "file" && ctx.swagger) {
          node.format = "binary";
          return "string";
        }
        const matched = types.find(
          (item) => item === type && (item !== "null" || ctx.jsonSchema),
        );
        return (
          matched ??
          ctx.invalid(location, "A schema type is invalid for this dialect.")
        );
      });
      if (nullable) node.types.push("null");
      node.types.sort();
    } else if (nullable) {
      this.unsupported(
        node,
        child(at, nullableKey),
        "Nullable without a local type cannot be translated reliably.",
      );
    }
    for (const key of descriptions) {
      if (schema[key] !== undefined)
        node[key] = ctx.text(schema[key], child(at, key));
    }
    for (const key of flags) {
      if (schema[key] !== undefined)
        node[key] = ctx.boolean(schema[key], child(at, key), false);
    }
    if (node.readOnly && node.writeOnly)
      ctx.invalid(at, "A schema cannot be both read-only and write-only.");
    if (schema.enum !== undefined) {
      const location = child(at, "enum");
      node.enum = ctx.array(schema.enum, location).map(canonical);
    }
    if (Object.hasOwn(schema, "const") && ctx.jsonSchema)
      node.const = canonical(schema.const);
    if (schema.required !== undefined) {
      const location = child(at, "required");
      node.required = ctx.strings(schema.required, location).sort();
      if (new Set(node.required).size !== node.required.length)
        ctx.invalid(location, "Required property names must be unique.");
    }
    if (schema.properties !== undefined) {
      const location = child(at, "properties");
      node.properties = ordered(
        keys(ctx.object(schema.properties, location)).map((key) => [
          key,
          this.edge(child(location, key)),
        ]),
      );
    }
    const additional = schema.additionalProperties;
    if (additional !== undefined) {
      node.additionalProperties =
        typeof additional === "boolean"
          ? additional
          : this.edge(child(at, "additionalProperties"));
    }
    if (schema.items !== undefined) node.items = this.edge(child(at, "items"));
    for (const key of compositions) {
      if (schema[key] === undefined) continue;
      const location = child(at, key);
      if (
        (key === "prefixItems" && !ctx.jsonSchema) ||
        (ctx.swagger && key !== "allOf")
      ) {
        this.unsupported(
          node,
          location,
          "Composition is unsupported in this dialect.",
        );
        continue;
      }
      const list = ctx.array(schema[key], location);
      if (list.length === 0)
        ctx.invalid(location, "A composition array must not be empty.");
      node[key] = list.map((_, index) => this.edge(child(location, index)));
      if (key === "prefixItems")
        this.unsupported(node, location, "Tuple generation is deferred.");
    }
    if (schema.discriminator !== undefined)
      this.discriminator(node, at, schema.discriminator);
    this.constraints(node, at, schema);
    for (const key of keys(schema)) {
      if (modeled.has(key) && (key !== "const" || ctx.jsonSchema)) continue;
      // A definition container imposes no assertion; referenced entries are enqueued by their resolved edges.
      if (
        annotations.has(key) ||
        (ctx.jsonSchema
          ? key === "$defs" || key === "$schema"
          : key === nullableKey) ||
        key.startsWith("x-")
      )
        continue;
      this.unsupported(
        node,
        child(at, key),
        "A schema keyword is not supported by IR v1 normalization.",
      );
    }
    node.unsupported?.sort();
    return node;
  }

  private constraints(
    node: SchemaNode,
    at: Location,
    schema: JsonObject,
  ): void {
    const { ctx } = this;
    const constraints: NonNullable<SchemaNode["constraints"]> = {};
    for (const key of nonnegative) {
      if (schema[key] === undefined) continue;
      const location = child(at, key);
      const value = ctx.number(schema[key], location);
      if (!Number.isInteger(value) || value < 0)
        ctx.invalid(location, "Expected a nonnegative integer constraint.");
      constraints[key] = value;
    }
    for (const key of numeric) {
      if (schema[key] === undefined) continue;
      const location = child(at, key);
      const value = ctx.number(schema[key], location);
      if (key === "multipleOf" && value <= 0)
        ctx.invalid(location, "Expected a positive multipleOf constraint.");
      constraints[key] = value;
    }
    for (const [key, bound] of [
      ["exclusiveMinimum", "minimum"],
      ["exclusiveMaximum", "maximum"],
    ] as const) {
      if (schema[key] === undefined) continue;
      const location = child(at, key);
      if (ctx.jsonSchema) constraints[key] = ctx.number(schema[key], location);
      else if (ctx.boolean(schema[key], location, false)) {
        if (constraints[bound] === undefined)
          ctx.invalid(
            location,
            "An exclusive bound requires its numeric bound.",
          );
        constraints[key] = constraints[bound];
        delete constraints[bound];
      }
    }
    if (schema.pattern !== undefined)
      constraints.pattern = ctx.text(schema.pattern, child(at, "pattern"));
    if (schema.uniqueItems !== undefined)
      constraints.uniqueItems = ctx.boolean(
        schema.uniqueItems,
        child(at, "uniqueItems"),
        false,
      );
    if (Object.keys(constraints).length > 0) node.constraints = constraints;
  }

  private discriminator(node: SchemaNode, at: Location, raw: Json): void {
    const { ctx } = this;
    const location = child(at, "discriminator");
    const spec = ctx.swagger
      ? { propertyName: raw }
      : ctx.object(raw, location);
    const property = ctx.text(
      spec.propertyName,
      ctx.swagger ? location : child(location, "propertyName"),
    );
    const mappingAt = child(location, "mapping");
    const explicit = ctx.map(spec.mapping, mappingAt);
    const mapping = new Map<string, string>();
    for (const name of keys(explicit)) {
      const entry = child(mappingAt, name);
      ctx.text(explicit[name], entry);
      const target = ctx.target(entry);
      if (!target) {
        this.unsupported(
          node,
          entry,
          "Discriminator mapping has no resolved schema edge.",
        );
        continue;
      }
      mapping.set(name, this.edge(target));
    }
    const branches = [...(node.oneOf ?? []), ...(node.anyOf ?? [])];
    for (const kind of ["oneOf", "anyOf"] as const) {
      (node[kind] ?? []).forEach((branchId, index) => {
        const branch = child(at, kind, index);
        const value = ctx.value(branch);
        if (!isObject(value) || !Object.hasOwn(value, "$ref")) return;
        const target = ctx.requireTarget(child(branch, "$ref"));
        if (Object.keys(value).length !== 1) {
          if (![...mapping.values()].includes(branchId)) {
            this.unsupported(
              node,
              branch,
              "An inline discriminator branch has no explicit mapping.",
            );
          }
          return;
        }
        const name = componentName(target);
        if (name === undefined || Object.hasOwn(explicit, name)) return;
        const id = this.edge(target);
        if (mapping.has(name) && mapping.get(name) !== id) {
          ctx.fail(
            location,
            "IR_DISCRIMINATOR_COLLISION",
            "Implicit discriminator names identify different schema branches.",
          );
        }
        mapping.set(name, id);
      });
    }
    node.discriminator = { property, mapping: ordered(mapping) };
    if (branches.length === 0) {
      this.unsupported(
        node,
        location,
        "Discriminator inheritance without explicit union branches is deferred.",
      );
    } else {
      this.discriminators.push({ node, at: location, branches });
    }
  }

  private validateDiscriminator(
    node: SchemaNode,
    at: Location,
    branches: string[],
  ): void {
    const reachable = (aliasesOnly: boolean) => {
      const targets = new Set(branches);
      // Set iteration also visits newly added targets, including in cyclic graphs.
      for (const id of targets) {
        if (aliasesOnly && !this.referenceAliases.has(id)) continue;
        const ref = this.nodes.get(id)?.ref;
        if (ref !== undefined) targets.add(ref);
      }
      return targets;
    };
    const candidates = reachable(true);
    const referenced = reachable(false);
    for (const [name, id] of Object.entries(
      node.discriminator?.mapping ?? {},
    )) {
      if (candidates.has(id)) continue;
      if (!referenced.has(id)) {
        this.ctx.fail(
          at,
          "IR_DISCRIMINATOR_TARGET",
          "A discriminator mapping does not identify a declared branch.",
        );
      }
      this.unsupported(
        node,
        child(at, "mapping", name),
        "A discriminator mapping bypasses constraints on its declared branch.",
      );
    }
    node.unsupported?.sort();
  }
}
