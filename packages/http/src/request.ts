const maxUrl = 8 * 1024;
const maxBody = 1024 * 1024;
const encoder = new TextEncoder();
const namePattern = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/u;
const segmentPattern = /^[A-Za-z0-9._~-]+$/u;
const reservedNames = new Set(["__proto__", "constructor", "prototype"]);

function invalid(): never {
  throw new TypeError("Invalid request shape.");
}

export function records(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null) return invalid();
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return invalid();
  return Object.fromEntries(
    Reflect.ownKeys(value).map((key) => {
      if (typeof key !== "string") return invalid();
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value"))
        return invalid();
      return [key, descriptor.value as unknown];
    }),
  );
}

export function only(value: Record<string, unknown>, names: readonly string[]) {
  if (Object.keys(value).some((key) => !names.includes(key))) invalid();
}

function dataArray(value: unknown[]): unknown[] {
  if (Object.getPrototypeOf(value) !== Array.prototype) return invalid();
  if (
    value.length > maxBody ||
    Reflect.ownKeys(value).length !== value.length + 1
  )
    return invalid();
  return Array.from({ length: value.length }, (_, index) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value"))
      return invalid();
    return descriptor.value as unknown;
  });
}

// Emit bounded JSON without executing getters, toJSON or user iterators. Use
// an explicit stack so deeply nested finite JSON does not exhaust the JS stack.
function jsonBody(value: unknown): string {
  type Frame = {
    object: object;
    keys?: string[];
    values: unknown[];
    next: number;
  };
  const frames: Frame[] = [];
  const active = new Set<object>();
  const parts: string[] = [];
  let remaining = maxBody;
  function append(text: string) {
    if (text.length > remaining) invalid();
    remaining -= encoder.encode(text).byteLength;
    if (remaining < 0) invalid();
    parts.push(text);
  }
  function quote(text: string) {
    if (text.length > remaining) invalid();
    append(JSON.stringify(text));
  }
  function visit(item: unknown) {
    if (typeof item === "string") quote(item);
    else if (typeof item === "number" && Number.isFinite(item))
      append(Object.is(item, -0) ? "-0" : String(item));
    else if (item === null || typeof item === "boolean") append(String(item));
    else if (typeof item === "object" && !active.has(item)) {
      active.add(item);
      if (Array.isArray(item)) {
        if (item.length > remaining) invalid();
        append("[");
        frames.push({ object: item, values: dataArray(item), next: 0 });
      } else {
        const entries = Object.entries(records(item));
        if (entries.length > remaining) invalid();
        append("{");
        frames.push({
          object: item,
          keys: entries.map(([key]) => key),
          values: entries.map(([, child]) => child),
          next: 0,
        });
      }
    } else invalid();
  }
  visit(value);
  while (frames.length > 0) {
    const frame = frames[frames.length - 1];
    if (frame.next === frame.values.length) {
      append(frame.keys ? "}" : "]");
      active.delete(frame.object);
      frames.pop();
      continue;
    }
    if (frame.next > 0) append(",");
    if (frame.keys) {
      quote(frame.keys[frame.next]);
      append(":");
    }
    visit(frame.values[frame.next++]);
  }
  return parts.join("");
}

function freezeJson(value: unknown) {
  if (typeof value !== "object" || value === null) return;
  const objects = [value];
  while (objects.length > 0) {
    const object = objects.pop()!;
    Object.freeze(object);
    for (const child of Object.values(object) as unknown[]) {
      if (typeof child === "object" && child !== null) objects.push(child);
    }
  }
}

function originFrom(value: unknown): string {
  if (typeof value !== "string" || value.length >= maxUrl) return invalid();
  const authority =
    /^https:\/\/([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::[0-9]+)?\/?$/u.exec(
      value,
    )?.[1];
  if (authority === undefined) return invalid();
  const url = new URL(value);
  // Reject alternate IP spellings that URL would silently rewrite.
  if (url.hostname !== authority.toLowerCase()) return invalid();
  // Destination approval belongs to the trusted application binding, not URL parsing.
  return url.origin;
}

function name(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= maxUrl &&
    namePattern.test(value) &&
    !reservedNames.has(value)
  );
}

function scalar(value: unknown): string {
  if (
    typeof value === "string" &&
    value.length <= maxUrl &&
    value.isWellFormed()
  )
    return value;
  if (
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  )
    return Object.is(value, -0) ? "-0" : String(value);
  return invalid();
}

function pathValue(value: unknown): string {
  const text = scalar(value);
  if (
    !text ||
    text === "." ||
    text === ".." ||
    /[%/\\]/u.test(text) ||
    [...text].some(
      (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
    )
  )
    return invalid();
  return encodeURIComponent(text).replace(
    /[!'()*]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function compileRequest(
  originValue: unknown,
  template: unknown,
  query: unknown,
  method: "GET" | "POST",
) {
  const origin = originFrom(originValue);
  if (
    typeof template !== "string" ||
    !template.startsWith("/") ||
    origin.length + template.length > maxUrl
  )
    return invalid();
  const pathKeys = new Set<string>();
  const segments =
    template === "/"
      ? []
      : template
          .slice(1)
          .split("/")
          .map((segment) => {
            const key = /^\{([^{}]+)\}$/u.exec(segment)?.[1];
            if (key !== undefined) {
              if (!name(key) || pathKeys.has(key)) return invalid();
              pathKeys.add(key);
              return { key } as const;
            }
            if (
              !segmentPattern.test(segment) ||
              segment === "." ||
              segment === ".."
            )
              return invalid();
            return { text: segment } as const;
          });
  if (!Array.isArray(query) || query.length > maxUrl) return invalid();
  const queryKeys = new Set<string>();
  for (const key of dataArray(query)) {
    if (!name(key) || queryKeys.has(key)) return invalid();
    queryKeys.add(key);
  }
  const sortedQuery = [...queryKeys].sort();

  return (
    input: unknown,
    check: (value: unknown) => boolean,
  ): { url: string; body?: string } => {
    const group = records(input);
    only(group, ["path", "query", "body"]);
    const path = Object.hasOwn(group, "path") ? records(group.path) : {};
    const query = Object.hasOwn(group, "query") ? records(group.query) : {};
    if (
      Object.keys(path).length !== pathKeys.size ||
      Object.keys(path).some((key) => !pathKeys.has(key)) ||
      Object.keys(query).some((key) => !queryKeys.has(key))
    )
      return invalid();

    let url = origin;
    const appendUrl = (suffix: string) => {
      if (url.length + suffix.length > maxUrl) invalid();
      url += suffix;
    };
    if (segments.length === 0) appendUrl("/");
    for (const segment of segments)
      appendUrl(
        `/${segment.key === undefined ? segment.text : pathValue(path[segment.key])}`,
      );
    let delimiter = "?";
    for (const key of sortedQuery) {
      if (!Object.hasOwn(query, key)) continue;
      const value = query[key];
      const encoded = new URLSearchParams([
        [key, value === null ? "null" : scalar(value)],
      ]).toString();
      appendUrl(`${delimiter}${encoded}`);
      delimiter = "&";
    }
    if (Object.hasOwn(group, "path")) group.path = Object.freeze(path);
    if (Object.hasOwn(group, "query")) group.query = Object.freeze(query);
    const hasBody = Object.hasOwn(group, "body");
    if ((method === "POST") !== hasBody) return invalid();
    let body: string | undefined;
    if (hasBody) {
      body = jsonBody(group.body);
      group.body = JSON.parse(body) as unknown;
      freezeJson(group.body);
    }
    if (check(Object.freeze(group)) !== true) return invalid();
    return body === undefined ? { url } : { url, body };
  };
}
