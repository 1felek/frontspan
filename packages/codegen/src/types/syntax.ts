// Lexical helpers for emitted TypeScript. Every string that originates in a
// contract (property names, enum values, descriptions) passes through one of
// these helpers; planned identifiers are validated, never rewritten.

export const compare = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

const identifierPattern = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

// ECMAScript reserved and strict-mode words, plus TypeScript names that cannot
// declare a type alias or would shadow a predefined type.
const reserved = new Set([
  "any",
  "arguments",
  "await",
  "bigint",
  "boolean",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "eval",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "intrinsic",
  "let",
  "never",
  "new",
  "null",
  "number",
  "object",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "string",
  "super",
  "switch",
  "symbol",
  "this",
  "throw",
  "true",
  "try",
  "type",
  "typeof",
  "undefined",
  "unknown",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

/** A planned export name usable as a type alias and namespace export. */
export function isExportName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    identifierPattern.test(name) &&
    !reserved.has(name)
  );
}

// Code points that are legal in source text but can hide or reorder code
// when rendered (Trojan Source), plus line separators, controls and invisible
// format marks. Controls are escaped by JSON.stringify in string literals.
function hidden(code: number): boolean {
  return (
    code <= 0x08 ||
    (code >= 0x0b && code <= 0x1f) ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0xad ||
    code === 0x61c ||
    code === 0x115f ||
    code === 0x1160 ||
    code === 0x17b4 ||
    code === 0x17b5 ||
    (code >= 0x180b && code <= 0x180f) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x3164 ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff0 && code <= 0xfffb)
  );
}

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** Replace hidden characters and lone surrogates with visible `\\uXXXX` text. */
function escapeHidden(text: string): string {
  let result = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (isHigh(code) && isLow(text.charCodeAt(i + 1))) {
      result += text.slice(i, i + 2);
      i++;
    } else if (hidden(code) || isHigh(code) || isLow(code)) {
      result += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      result += text[i];
    }
  }
  return result;
}

/** A double-quoted TypeScript string literal containing only safe characters. */
export function stringLiteral(value: string): string {
  // JSON.stringify escapes quotes, backslashes, C0 controls and lone surrogates.
  return escapeHidden(JSON.stringify(value));
}

/** A property name for a type literal member. */
export function propertyKey(name: string): string {
  return identifierPattern.test(name) ? name : stringLiteral(name);
}

/**
 * JSDoc lines for untrusted documentation text. Comment terminators are
 * neutralized and unsafe characters are shown as visible escape text.
 */
export function docLines(text: string | undefined): string[] {
  if (text === undefined) return [];
  const lines = text
    .split(/\r\n|[\n\r\u2028\u2029]/)
    .map((line) => escapeHidden(line).replaceAll("*/", "*\\/").trimEnd());
  while (lines.length > 0 && lines[0] === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function printDoc(lines: readonly string[], indent: string): string {
  if (lines.length === 0) return "";
  if (lines.length === 1) return `${indent}/** ${lines[0]} */\n`;
  const body = lines
    .map((line) => (line === "" ? `${indent} *` : `${indent} * ${line}`))
    .join("\n");
  return `${indent}/**\n${body}\n${indent} */\n`;
}

/** A project-relative POSIX module path such as `src/generated/a/types.ts`. */
export function isModulePath(path: unknown): path is string {
  if (typeof path !== "string" || !path.endsWith(".ts")) return false;
  if (path.endsWith(".d.ts")) return false;
  const segments = path.split("/");
  return segments.every(
    (segment) =>
      segment !== "" &&
      segment !== "." &&
      segment !== ".." &&
      // Specifiers are emitted as string literals; keep them plain.
      /^[A-Za-z0-9._-]+$/.test(segment),
  );
}

/** An ESM-compatible relative specifier from one planned module to another. */
export function moduleSpecifier(from: string, to: string): string {
  const source = from.split("/").slice(0, -1);
  const target = to.split("/");
  let common = 0;
  while (
    common < source.length &&
    common < target.length - 1 &&
    source[common] === target[common]
  ) {
    common++;
  }
  const up = source.length - common;
  const rest = target.slice(common).join("/").replace(/\.ts$/, ".js");
  return up === 0 ? `./${rest}` : `${"../".repeat(up)}${rest}`;
}

export const generatedHeader = "// Generated by Frontspan. Do not edit.\n";

/** `import type { ... } from "...";` or `export type { ... } from "...";`. */
export function namedClause(
  prefix: "import type" | "export type",
  names: readonly string[],
  specifier: string,
): string {
  const from = `from ${stringLiteral(specifier)};`;
  const single = `${prefix} { ${names.join(", ")} } ${from}`;
  if (single.length <= 80) return `${single}\n`;
  return `${prefix} {\n${names.map((name) => `  ${name},\n`).join("")}} ${from}\n`;
}
