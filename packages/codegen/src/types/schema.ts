// Maps selected IR schema nodes to TypeScript type expressions. Schemas with
// a planned model symbol are referenced by name; every other node is inlined.
// Unsupported or ambiguous selected semantics are reported, never widened.
import type { Json, SchemaNode } from "@frontspan/core";
import {
  intersection,
  keyword,
  union,
  type Member,
  type TypeExpr,
} from "./ast.js";
import type { Report } from "./diagnostics.js";
import type { PlanIndex } from "./plan-index.js";
import { compare, docLines, stringLiteral } from "./syntax.js";

/** Inline nesting allowed below one declaration before failing closed. */
export const maxInlineDepth = 64;
/** Schema nodes expanded in one emitter run before failing closed. */
export const maxExpandedNodes = 100_000;

/** Model references collected while rendering one declaration. */
export type Usage = {
  readonly references: Set<string>;
  /** Models referenced outside any property, index or array element. */
  readonly unguarded: Set<string>;
};

export const newUsage = (): Usage => ({
  references: new Set(),
  unguarded: new Set(),
});

const never = keyword("never");

const assertions = [
  "types",
  "enum",
  "const",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "prefixItems",
  "allOf",
  "anyOf",
  "oneOf",
  "discriminator",
] as const satisfies readonly (keyof SchemaNode)[];

type Literal = null | boolean | number | string;

const literalRank = (value: Literal) =>
  value === null
    ? 0
    : typeof value === "boolean"
      ? 1
      : typeof value === "number"
        ? 2
        : 3;

function compareLiterals(a: Literal, b: Literal): number {
  const rank = literalRank(a) - literalRank(b);
  if (rank !== 0) return rank;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return compare(a, b);
  return Number(a) - Number(b);
}

function literalText(value: Literal): string {
  if (typeof value === "string") return stringLiteral(value);
  if (typeof value === "number")
    return Object.is(value, -0) ? "0" : String(value);
  return String(value);
}

const isLiteral = (value: Json): value is Literal =>
  value === null ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value)) ||
  typeof value === "string";

export class SchemaTypes {
  private expanded = 0;
  private restrictedAtValue: ReadonlySet<string> | undefined;

  constructor(
    private readonly index: PlanIndex,
    private readonly report: Report,
  ) {}

  /** The JSDoc lines for a schema node's own description. */
  doc(schemaId: string): string[] {
    const { schemas } = this.index.ir;
    return Object.hasOwn(schemas, schemaId)
      ? docLines(schemas[schemaId]!.description)
      : [];
  }

  /** The right-hand side of a planned model's type alias. */
  declaration(schemaId: string, usage: Usage): TypeExpr {
    return this.expand(schemaId, usage, false, [schemaId]);
  }

  /** A type expression for a schema used at a property, element or body site. */
  use(
    schemaId: string,
    usage: Usage,
    guarded: boolean,
    stack: readonly string[] = [],
  ): TypeExpr {
    const model = this.index.models.get(schemaId);
    if (model !== undefined) {
      usage.references.add(schemaId);
      if (!guarded) usage.unguarded.add(schemaId);
      return { kind: "reference", name: model.exportName };
    }
    if (stack.includes(schemaId)) {
      this.report({
        code: "GEN_RECURSION_UNPLANNED",
        message:
          "A recursive schema reference is not planned as a named model and cannot be inlined.",
        schemaId,
      });
      return never;
    }
    if (stack.length >= maxInlineDepth) {
      this.report({
        code: "GEN_OUTPUT_LIMIT",
        message: "An inline schema exceeds the supported nesting depth.",
        schemaId,
      });
      return never;
    }
    return this.expand(schemaId, usage, guarded, [...stack, schemaId]);
  }

  private fail(code: string, message: string, schemaId: string): TypeExpr {
    this.report({ code, message, schemaId });
    return never;
  }

  /** Follow composition and aliases, not edges to nested property/item values. */
  private restrictedObjectExpressions(): ReadonlySet<string> {
    if (this.restrictedAtValue !== undefined) return this.restrictedAtValue;
    const parents = new Map<string, string[]>();
    const restricted = new Set<string>();
    for (const id of this.index.selectedSchemaIds) {
      const node = this.index.ir.schemas[id]!;
      if (
        node.types?.includes("object") &&
        (node.additionalProperties === false ||
          typeof node.additionalProperties === "string")
      )
        restricted.add(id);
      for (const children of [
        node.allOf,
        node.anyOf,
        node.oneOf,
        node.ref === undefined ? undefined : [node.ref],
      ]) {
        for (const child of children ?? []) {
          const list = parents.get(child) ?? [];
          list.push(id);
          parents.set(child, list);
        }
      }
    }
    // Set iteration visits newly added parents as well and terminates on cycles.
    for (const id of restricted) {
      for (const parent of parents.get(id) ?? []) restricted.add(parent);
    }
    this.restrictedAtValue = restricted;
    return restricted;
  }

  private expand(
    schemaId: string,
    usage: Usage,
    guarded: boolean,
    stack: readonly string[],
  ): TypeExpr {
    const { schemas } = this.index.ir;
    if (!Object.hasOwn(schemas, schemaId))
      return this.fail(
        "GEN_SCHEMA_INVALID",
        "A referenced schema is missing from the selected IR.",
        schemaId,
      );
    if (++this.expanded > maxExpandedNodes)
      return this.fail(
        "GEN_OUTPUT_LIMIT",
        "The selected schemas expand beyond the supported output size.",
        schemaId,
      );
    const node = schemas[schemaId]!;
    if (node.unsupported !== undefined && node.unsupported.length > 0)
      this.fail(
        "GEN_SCHEMA_UNSUPPORTED",
        "A selected schema uses an unsupported keyword.",
        schemaId,
      );
    if (node.prefixItems !== undefined)
      this.fail(
        "GEN_SCHEMA_UNSUPPORTED",
        "Tuple schemas are not generated.",
        schemaId,
      );
    if (node.readOnly === true || node.writeOnly === true)
      this.fail(
        "GEN_SCHEMA_UNSUPPORTED",
        "Direction-specific readOnly or writeOnly requiredness is not generated.",
        schemaId,
      );
    if (node.format === "binary")
      this.fail(
        "GEN_SCHEMA_UNSUPPORTED",
        "Binary payload types depend on the shared transport contract.",
        schemaId,
      );
    const asserted = assertions.filter((key) => node[key] !== undefined);

    if (node.booleanSchema !== undefined) {
      if (asserted.length > 0 || node.ref !== undefined)
        return this.fail(
          "GEN_SCHEMA_INVALID",
          "A boolean schema cannot carry other assertions.",
          schemaId,
        );
      return keyword(node.booleanSchema ? "unknown" : "never");
    }
    if (node.ref !== undefined) {
      if (asserted.length > 0)
        return this.fail(
          "GEN_SCHEMA_UNSUPPORTED",
          "A reference with adjacent assertions is not generated.",
          schemaId,
        );
      return this.use(node.ref, usage, guarded, stack);
    }

    const constraintCount =
      (node.allOf?.length ?? 0) +
      Number(node.anyOf !== undefined) +
      Number(node.oneOf !== undefined) +
      Number(
        node.types !== undefined ||
          node.enum !== undefined ||
          Object.hasOwn(node, "const"),
      );
    if (constraintCount > 1 && this.restrictedObjectExpressions().has(schemaId))
      return this.fail(
        "GEN_SCHEMA_UNSUPPORTED",
        "An intersection cannot preserve the selected additionalProperties restrictions in TypeScript.",
        schemaId,
      );

    const parts: TypeExpr[] = [];
    for (const member of node.allOf ?? [])
      parts.push(this.use(member, usage, guarded, stack));
    const base = this.base(node, usage, stack);
    if (base !== undefined) parts.push(base);
    for (const options of [node.anyOf, node.oneOf]) {
      // oneOf exclusivity is a runtime validation rule; the static type is a union.
      if (options !== undefined)
        parts.push(
          union(
            options.map((member) => this.use(member, usage, guarded, stack)),
          ),
        );
    }
    return intersection(parts);
  }

  private base(
    node: Readonly<SchemaNode>,
    usage: Usage,
    stack: readonly string[],
  ): TypeExpr | undefined {
    const types = node.types === undefined ? undefined : new Set(node.types);
    const literals = this.literals(node, types);
    if (literals !== undefined) return literals;
    if (types === undefined) {
      if (
        node.properties !== undefined ||
        node.required !== undefined ||
        node.additionalProperties !== undefined
      )
        this.fail(
          "GEN_SCHEMA_UNSUPPORTED",
          "Object keywords require an explicit object type.",
          node.id,
        );
      if (node.items !== undefined)
        this.fail(
          "GEN_SCHEMA_UNSUPPORTED",
          "Array keywords require an explicit array type.",
          node.id,
        );
      return;
    }
    const members: TypeExpr[] = [];
    if (types.has("object")) members.push(this.object(node, usage, stack));
    if (types.has("array"))
      members.push({
        kind: "array",
        element:
          node.items === undefined
            ? keyword("unknown")
            : this.use(node.items, usage, true, stack),
      });
    if (types.has("string")) members.push(keyword("string"));
    // JSON numbers decode to JS numbers; integer-ness and int64 precision are runtime limits.
    if (types.has("number") || types.has("integer"))
      members.push(keyword("number"));
    if (types.has("boolean")) members.push(keyword("boolean"));
    if (types.has("null")) members.push(keyword("null"));
    return union(members);
  }

  private literals(
    node: Readonly<SchemaNode>,
    types: ReadonlySet<string> | undefined,
  ): TypeExpr | undefined {
    const hasConst = Object.hasOwn(node, "const");
    if (node.enum === undefined && !hasConst) return;
    let values: readonly Json[] = node.enum ?? [node.const as Json];
    if (hasConst && node.enum !== undefined) {
      const expected = JSON.stringify(node.const);
      values = values.filter((value) => JSON.stringify(value) === expected);
    }
    const literals: Literal[] = [];
    for (const value of values) {
      if (!isLiteral(value)) {
        this.fail(
          "GEN_SCHEMA_UNSUPPORTED",
          "Enumerations with object or array members are not generated.",
          node.id,
        );
        continue;
      }
      if (
        types !== undefined &&
        !(value === null
          ? types.has("null")
          : typeof value === "boolean"
            ? types.has("boolean")
            : typeof value === "number"
              ? types.has("number") ||
                (types.has("integer") && Number.isInteger(value))
              : types.has("string"))
      ) {
        this.fail(
          "GEN_SCHEMA_INVALID",
          "An enumeration value contradicts the declared schema type.",
          node.id,
        );
        continue;
      }
      literals.push(value);
    }
    if (types?.has("null") === true && !values.includes(null))
      this.fail(
        "GEN_SCHEMA_AMBIGUOUS",
        "A nullable enumeration does not list null, so its nullability is ambiguous.",
        node.id,
      );
    if (values.length === 0)
      return this.fail(
        "GEN_SCHEMA_INVALID",
        "An enumeration admits no value.",
        node.id,
      );
    const texts = new Set<string>();
    const members: TypeExpr[] = [];
    for (const value of literals.sort(compareLiterals)) {
      const text = literalText(value);
      if (texts.has(text)) continue;
      texts.add(text);
      members.push({ kind: "literal", text });
    }
    return union(members);
  }

  private object(
    node: Readonly<SchemaNode>,
    usage: Usage,
    stack: readonly string[],
  ): TypeExpr {
    const required = new Set(node.required ?? []);
    const properties = node.properties ?? {};
    const additional = node.additionalProperties;
    const additionalType =
      typeof additional === "string"
        ? this.use(additional, usage, true, stack)
        : undefined;
    const members: Member[] = [];
    for (const key of Object.keys(properties).sort(compare)) {
      const id = properties[key]!;
      members.push({
        key,
        optional: !required.has(key),
        type: this.use(id, usage, true, stack),
        doc: this.doc(id),
      });
    }
    for (const key of required) {
      if (Object.hasOwn(properties, key)) continue;
      if (additional === false)
        this.fail(
          "GEN_SCHEMA_INVALID",
          "A required property is forbidden by additionalProperties: false.",
          node.id,
        );
      // Required but undeclared: present with any value allowed for extra keys.
      members.push({
        key,
        optional: false,
        type: additionalType ?? keyword("unknown"),
        doc: [],
      });
    }
    members.sort((a, b) => compare(a.key, b.key));
    let index: TypeExpr | undefined;
    if (additionalType !== undefined) {
      // TypeScript requires declared members to fit the index signature.
      index = union([
        additionalType,
        ...members.map((member) => member.type),
        ...(members.some((member) => member.optional)
          ? [keyword("undefined")]
          : []),
      ]);
    } else if (members.length === 0) {
      index = keyword(additional === false ? "never" : "unknown");
    }
    return { kind: "object", members, ...(index !== undefined && { index }) };
  }
}
