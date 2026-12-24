import type { HttpMethod } from "./config-types.js";

export type Id = string;
export type Json =
  null | boolean | number | string | Json[] | { [key: string]: Json };
export type Pointer = string;
export type SchemaId = Id;

export interface Origin {
  resourceId: Id;
  documentId: Id; // Opaque stable identity, not a raw credentialed URL.
  pointer: Pointer;
  sourceVersion: string;
}

export interface ContractIR {
  irVersion: 1;
  sources: Record<Id, SourceContract>;
  schemas: Record<SchemaId, SchemaNode>;
  endpoints: Record<Id, ExposedContract>;
}

export interface SourceContract {
  id: Id;
  resourceId: Id;
  kind: "openapi";
  version: "2.0" | `3.0.${number}` | `3.1.${number}`;
  documentDigest: string;
  operations: Record<Id, SourceOperation>;
  securitySchemes: Record<Id, SecurityScheme>;
}

export interface SourceOperation {
  id: Id;
  method: HttpMethod;
  path: string;
  operationId?: string;
  tags: string[];
  deprecated?: boolean;
  origin: Origin;
  parameters: Parameter[];
  request?: { required: boolean; media: Media[] };
  responses: Response[];
  security: SecurityAlternative[];
}

export interface Parameter {
  name: string;
  in: "path" | "query" | "header" | "cookie";
  required: boolean;
  schema: SchemaId;
  style: string;
  explode: boolean;
  allowReserved: boolean;
  origin: Origin;
}

export interface Media {
  contentType: string;
  schema?: SchemaId;
  encoding?: Record<
    string,
    { contentType?: string; style?: string; explode?: boolean }
  >;
}

export interface Response {
  status: string; // Exact status, allowed range, or default.
  media: Media[]; // Empty array = no declared body.
  headers: Record<string, SchemaId>;
}

export type SecurityScheme =
  | { kind: "http"; scheme: string; bearerFormat?: string }
  | { kind: "apiKey"; in: "header" | "query" | "cookie"; name: string }
  | { kind: "oauth2" | "openIdConnect" | "mutualTLS"; metadata: Json };

// AND within, OR across alternatives; an empty object represents an anonymous alternative.
export type SecurityAlternative = Record<Id, string[]>;

export interface ExposedContract {
  id: Id;
  domain: string;
  name: string;
  source: { resourceId: Id; operationId: Id };
  execution:
    | { mode: "direct" }
    | { mode: "types-only" }
    | { mode: "proxy"; method: HttpMethod; path: string };
  parameters: Parameter[];
  request?: { required: boolean; media: Media[] };
  success: Response[];
  errors: Response[];
  responseKind: "data" | "paginated" | "empty" | "binary";
  responseMapping?: Record<string, Pointer>;
  query: { kind: "query" | "mutation" | "none"; invalidates?: Id[] };
  policyRef: Id; // Effective validated runtime policy, no resolved values.
}

export type Primitive = "string" | "number" | "integer" | "boolean" | "null";

export interface SchemaNode {
  id: SchemaId;
  origin: Origin;
  title?: string;
  description?: string;
  // Adjacent schema keywords combine as constraints, not mutually exclusive variants.
  booleanSchema?: boolean;
  ref?: SchemaId;
  types?: Array<Primitive | "array" | "object">;
  enum?: Json[];
  const?: Json;
  properties?: Record<string, SchemaId>;
  required?: string[];
  additionalProperties?: boolean | SchemaId;
  items?: SchemaId;
  prefixItems?: SchemaId[];
  allOf?: SchemaId[];
  anyOf?: SchemaId[];
  oneOf?: SchemaId[];
  discriminator?: { property: string; mapping: Record<string, SchemaId> };
  readOnly?: boolean;
  writeOnly?: boolean;
  format?: string;
  constraints?: {
    minLength?: number;
    maxLength?: number;
    pattern?: string;
    minimum?: number;
    maximum?: number;
    exclusiveMinimum?: number;
    exclusiveMaximum?: number;
    multipleOf?: number;
    minItems?: number;
    maxItems?: number;
    uniqueItems?: boolean;
    minProperties?: number;
    maxProperties?: number;
  };
  unsupported?: string[]; // Diagnostic keyword pointers; never silently dropped.
}

export interface Diagnostic {
  code: string;
  severity: "error" | "warning" | "info";
  phase:
    | "config"
    | "load"
    | "parse"
    | "resolve"
    | "normalize"
    | "select"
    | "project"
    | "generate";
  message: string;
  origin?: Origin;
  endpointId?: Id;
  schemaId?: SchemaId;
}
