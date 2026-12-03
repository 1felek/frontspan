import type { Diagnostic, Json as IRJson, Origin } from "@frontspan/core";
import type {
  Json,
  OperationFinding,
  ResolvedInput,
} from "../internal/contracts.js";
import type { JsonObject, Location } from "./model.js";

export function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function ordered<T>(
  entries: Iterable<readonly [string, T]>,
): Record<string, T> {
  return Object.fromEntries([...entries].sort(([a], [b]) => compare(a, b)));
}

export function keys(object: object): string[] {
  return Object.keys(object).sort(compare);
}

function token(value: string): string {
  return value.replaceAll("~", "~0").replaceAll("/", "~1");
}

export function child(
  location: Location,
  ...parts: (number | string)[]
): Location {
  let { pointer } = location;
  for (const part of parts) pointer = `${pointer}/${token(String(part))}`;
  return { documentId: location.documentId, pointer };
}

export function canonical(value: Json): IRJson {
  if (isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  return ordered(keys(value).map((key) => [key, canonical(value[key])]));
}

export function isArray(value: Json | undefined): value is readonly Json[] {
  return Array.isArray(value);
}

export function isObject(value: Json | undefined): value is JsonObject {
  return value !== null && typeof value === "object" && !isArray(value);
}

function compareDiagnostics(a: Diagnostic, b: Diagnostic): number {
  return (
    compare(a.phase, b.phase) ||
    compare(a.origin?.resourceId ?? "", b.origin?.resourceId ?? "") ||
    compare(a.origin?.pointer ?? "", b.origin?.pointer ?? "") ||
    compare(a.code, b.code) ||
    compare(a.origin?.documentId ?? "", b.origin?.documentId ?? "") ||
    compare(a.message, b.message)
  );
}

const locationKey = ({ documentId, pointer }: Location) =>
  JSON.stringify([documentId, pointer]);

export class InvalidInput extends Error {
  constructor(readonly diagnostic: Diagnostic) {
    super(diagnostic.message);
  }
}

export class Context {
  readonly root: Location;
  readonly diagnostics: Diagnostic[] = [];
  readonly swagger: boolean;
  readonly jsonSchema: boolean;
  private readonly edges = new Map<string, Location>();
  private readonly operationFindings: OperationFinding[] = [];

  constructor(readonly input: ResolvedInput) {
    this.root = { documentId: input.rootDocumentId, pointer: "" };
    this.swagger = input.dialect === "2.0";
    this.jsonSchema = /^3\.1\.\d+$/.test(input.dialect);
  }

  indexRefs(): void {
    const edges = this.input.refs.map((row) => ({
      from: { documentId: row.fromDocumentId, pointer: row.fromPointer },
      to: { documentId: row.toDocumentId, pointer: row.toPointer },
    }));
    edges.sort(
      (a, b) =>
        compare(locationKey(a.from), locationKey(b.from)) ||
        compare(locationKey(a.to), locationKey(b.to)),
    );
    for (const { from, to } of edges) {
      const key = locationKey(from);
      if (this.edges.has(key))
        this.fail(
          from,
          "IR_DUPLICATE_REFERENCE",
          "Multiple edges have the same reference origin.",
        );
      this.value(from);
      this.value(to);
      this.edges.set(key, to);
    }
  }

  origin(location: Location): Origin {
    return {
      resourceId: this.input.resourceId,
      documentId: location.documentId,
      pointer: location.pointer,
      sourceVersion: this.input.dialect,
    };
  }

  fail(location: Location, code: string, message: string): never {
    throw new InvalidInput({
      code,
      message,
      phase: "normalize",
      severity: "error",
      origin: this.origin(location),
    });
  }

  invalid(location: Location, message: string): never {
    return this.fail(location, "IR_INVALID_STRUCTURE", message);
  }

  warn(
    location: Location,
    code: string,
    message: string,
    schemaId?: string,
  ): void {
    this.diagnostics.push({
      code,
      message,
      phase: "normalize",
      severity: "warning",
      origin: this.origin(location),
      ...(schemaId === undefined ? {} : { schemaId }),
    });
  }

  warnOperation(operationId: string, origin: Origin, message: string): void {
    const diagnostic: Diagnostic = {
      code: "IR_UNSUPPORTED_OPERATION",
      phase: "normalize",
      severity: "warning",
      origin,
      message,
    };
    this.diagnostics.push(diagnostic);
    this.operationFindings.push({ operationId, diagnostic });
  }

  value(location: Location): Json {
    const { documentId, pointer } = location;
    if (
      pointer !== "" &&
      (!pointer.startsWith("/") || /~(?![01])/u.test(pointer))
    ) {
      this.fail(
        location,
        "IR_INVALID_POINTER",
        "Expected a canonical JSON pointer.",
      );
    }
    const { documents } = this.input;
    if (!Object.hasOwn(documents, documentId)) {
      this.fail(
        location,
        "REF_UNRESOLVED",
        "A document referenced by the resolved input is missing.",
      );
    }
    let value = documents[documentId].json;
    for (const encoded of pointer === "" ? [] : pointer.slice(1).split("/")) {
      const part = encoded.replaceAll("~1", "/").replaceAll("~0", "~");
      if (
        isArray(value) &&
        /^(0|[1-9][0-9]*)$/.test(part) &&
        Number(part) < value.length &&
        Object.hasOwn(value, part)
      ) {
        value = value[Number(part)];
      } else if (isObject(value) && Object.hasOwn(value, part)) {
        value = value[part];
      } else {
        this.fail(
          location,
          "REF_UNRESOLVED",
          "A pointer referenced by the resolved input is missing.",
        );
      }
    }
    return value;
  }

  target(location: Location): Location | undefined {
    return this.edges.get(locationKey(location));
  }

  requireTarget(location: Location): Location {
    return (
      this.target(location) ??
      this.fail(location, "REF_UNRESOLVED", "A reference has no resolved edge.")
    );
  }

  object(value: Json | undefined, location: Location): JsonObject {
    if (!isObject(value)) this.invalid(location, "Expected an object.");
    return value;
  }

  map(value: Json | undefined, location: Location): JsonObject {
    return value === undefined ? {} : this.object(value, location);
  }

  array(value: Json | undefined, location: Location): readonly Json[] {
    if (!isArray(value)) this.invalid(location, "Expected an array.");
    return value;
  }

  text(value: Json | undefined, location: Location): string {
    if (typeof value !== "string") this.invalid(location, "Expected a string.");
    return value;
  }

  strings(value: Json | undefined, location: Location): string[] {
    return this.array(value, location).map((item, i) =>
      this.text(item, child(location, i)),
    );
  }

  boolean(
    value: Json | undefined,
    location: Location,
    fallback: boolean,
  ): boolean {
    if (value === undefined) return fallback;
    if (typeof value !== "boolean")
      this.invalid(location, "Expected a boolean.");
    return value;
  }

  number(value: Json | undefined, location: Location): number {
    if (typeof value !== "number" || !Number.isFinite(value))
      this.invalid(location, "Expected a finite number.");
    return value;
  }

  referenceObject(location: Location): [Location, JsonObject] {
    const visited = new Set<string>();
    for (;;) {
      const value = this.object(this.value(location), location);
      if (!Object.hasOwn(value, "$ref")) return [location, value];
      const key = locationKey(location);
      if (visited.has(key))
        this.fail(
          location,
          "IR_REFERENCE_CYCLE",
          "A non-schema reference chain is cyclic.",
        );
      visited.add(key);
      const allowed = this.jsonSchema
        ? ["$ref", "summary", "description"]
        : ["$ref"];
      if (keys(value).some((name) => !allowed.includes(name))) {
        this.fail(
          location,
          "IR_REFERENCE_SIBLINGS",
          "Siblings of this reference cannot be combined unambiguously.",
        );
      }
      const ref = child(location, "$ref");
      this.text(value.$ref, ref);
      location = this.requireTarget(ref);
    }
  }

  pathItem(location: Location): {
    fields: ReadonlyMap<string, Location>;
    deferred: boolean;
  } {
    const visited = new Set<string>();
    const fields = new Map<string, Location>();
    let deferred = false;
    for (;;) {
      const value = this.object(this.value(location), location);
      const ref = Object.hasOwn(value, "$ref");
      const key = locationKey(location);
      if (visited.has(key))
        this.fail(
          location,
          "IR_REFERENCE_CYCLE",
          "A non-schema reference chain is cyclic.",
        );
      visited.add(key);
      for (const name of keys(value)) {
        if (name === "$ref" || name.startsWith("x-")) continue;
        const at = child(location, name);
        if (fields.has(name))
          this.fail(
            at,
            "IR_REFERENCE_SIBLINGS",
            "A Path Item field occurs on both sides of a reference.",
          );
        fields.set(name, at);
        if (name === "summary" || name === "description")
          this.text(value[name], at);
        else if (ref) deferred = true;
      }
      if (!ref) return { fields, deferred };
      const refAt = child(location, "$ref");
      this.text(value.$ref, refAt);
      location = this.requireTarget(refAt);
    }
  }

  sortedDiagnostics(): Diagnostic[] {
    return this.diagnostics.sort(compareDiagnostics);
  }

  sortedOperationFindings(): OperationFinding[] {
    return this.operationFindings.sort(
      (a, b) =>
        compareDiagnostics(a.diagnostic, b.diagnostic) ||
        compare(a.operationId, b.operationId),
    );
  }
}
