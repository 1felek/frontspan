import { portablePath, fold } from "../internal/validation.js";

const reserved = new Set(
  "arguments await break case catch class const constructor continue debugger default delete do else enum eval export extends false finally for function if implements import in instanceof interface let new null package private protected prototype public return static super switch this throw true try typeof var void while with yield __proto__".split(
    " ",
  ),
);

export const endpointName = (name: string) =>
  /^[a-z][A-Za-z0-9]*$/u.test(name) && !reserved.has(name);
export const pascalEndpoint = (name: string) =>
  name[0].toUpperCase() + name.slice(1);

export function namespaceName(domain: string): string | undefined {
  if (
    !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(domain) ||
    !portablePath(domain) ||
    fold(domain) === "index"
  )
    return undefined;
  const alias = domain.replace(/-([a-z0-9])/gu, (_, ch: string) =>
    ch.toUpperCase(),
  );
  return reserved.has(alias) ? undefined : alias;
}

function pascalWords(text: string): string {
  return (text.match(/[A-Za-z0-9]+/gu) ?? []).map(pascalEndpoint).join("");
}

export function namedSchemaPointer(pointer: string): boolean {
  return /^\/(?:definitions|\$defs|components\/schemas)\/[^/]*$/u.test(pointer);
}

export function modelName(pointer: string): string | undefined {
  if (
    !pointer.isWellFormed() ||
    (pointer !== "" && !pointer.startsWith("/")) ||
    /~(?![01])/u.test(pointer)
  )
    return undefined;
  const segments = pointer
    .slice(1)
    .split("/")
    .map((token) => token.replace(/~1/gu, "/").replace(/~0/gu, "~"));
  const name = namedSchemaPointer(pointer)
    ? pascalWords(segments.at(-1) ?? "")
    : `Inline${segments.map(pascalWords).join("") || "Root"}`;
  return /^[A-Za-z][A-Za-z0-9]*$/u.test(name) && !reserved.has(name)
    ? name
    : undefined;
}
