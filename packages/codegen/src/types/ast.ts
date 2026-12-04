// A small structured representation of emitted type expressions. Rendering
// goes through this printer rather than string concatenation so precedence,
// indentation and escaping are handled in one place.
import { printDoc, propertyKey } from "./syntax.js";

export type Keyword =
  | "boolean"
  | "never"
  | "null"
  | "number"
  | "string"
  | "undefined"
  | "unknown"
  | "void";

export type Member = Readonly<{
  key: string;
  optional: boolean;
  type: TypeExpr;
  doc: readonly string[];
}>;

export type TypeExpr =
  | Readonly<{ kind: "keyword"; name: Keyword }>
  | Readonly<{ kind: "literal"; text: string }>
  | Readonly<{ kind: "reference"; name: string }>
  | Readonly<{ kind: "array"; element: TypeExpr }>
  | Readonly<{ kind: "union"; members: readonly TypeExpr[] }>
  | Readonly<{ kind: "intersection"; members: readonly TypeExpr[] }>
  | Readonly<{
      kind: "object";
      members: readonly Member[];
      index?: TypeExpr;
    }>;

export const keyword = (name: Keyword): TypeExpr => ({ kind: "keyword", name });

function combine(
  kind: "union" | "intersection",
  members: readonly TypeExpr[],
  empty: Keyword,
): TypeExpr {
  const flat: TypeExpr[] = [];
  const seen = new Set<string>();
  for (const member of members) {
    for (const item of member.kind === kind ? member.members : [member]) {
      const text = printType(item, "");
      if (seen.has(text)) continue;
      seen.add(text);
      flat.push(item);
    }
  }
  if (flat.length === 0) return keyword(empty);
  if (flat.length === 1) return flat[0]!;
  return { kind, members: flat };
}

/** A union; duplicate members are removed and an empty union is `never`. */
export const union = (members: readonly TypeExpr[]): TypeExpr =>
  combine("union", members, "never");

/** An intersection; an empty intersection is `unknown`. */
export const intersection = (members: readonly TypeExpr[]): TypeExpr =>
  combine("intersection", members, "unknown");

const step = "  ";

export function printType(type: TypeExpr, indent: string): string {
  switch (type.kind) {
    case "keyword":
      return type.name;
    case "literal":
      return type.text;
    case "reference":
      return type.name;
    case "array": {
      const element = printType(type.element, indent);
      return type.element.kind === "union" ||
        type.element.kind === "intersection"
        ? `(${element})[]`
        : `${element}[]`;
    }
    case "union":
      return type.members
        .map((member) => printType(member, indent))
        .join(" | ");
    case "intersection":
      return type.members
        .map((member) =>
          member.kind === "union"
            ? `(${printType(member, indent)})`
            : printType(member, indent),
        )
        .join(" & ");
    case "object": {
      if (type.members.length === 0 && type.index === undefined) return "{}";
      const inner = indent + step;
      let body = "";
      for (const member of type.members) {
        body += printDoc(member.doc, inner);
        body += `${inner}${propertyKey(member.key)}${member.optional ? "?" : ""}: ${printType(member.type, inner)};\n`;
      }
      if (type.index !== undefined)
        body += `${inner}[key: string]: ${printType(type.index, inner)};\n`;
      return `{\n${body}${indent}}`;
    }
  }
}
