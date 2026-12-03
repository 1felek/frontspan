import type {
  ContractIR,
  Diagnostic,
  EndpointConfig,
  HttpMethod,
  Json as CoreJson,
  SourceContract,
} from "@frontspan/core";

export type Json =
  | Exclude<CoreJson, object>
  | readonly Json[]
  | { readonly [key: string]: Json };

type ReadonlyData<T> = [CoreJson] extends [T]
  ? Json | Exclude<T, CoreJson>
  : { readonly [K in keyof T]: ReadonlyData<T[K]> };
export type Dialect = SourceContract["version"];
export type Pointer = "" | `/${string}`;

export type ResolvedDocument = Readonly<{
  json: Json;
  rawDigest: `sha256:${string}`;
}>;

export type ReferenceEdge = Readonly<{
  fromDocumentId: string;
  fromPointer: Pointer;
  toDocumentId: string;
  toPointer: Pointer;
}>;

export type ResolvedInput = Readonly<{
  resourceId: string;
  rootDocumentId: string;
  dialect: Dialect;
  documents: Readonly<Record<string, ResolvedDocument>>;
  refs: readonly ReferenceEdge[];
}>;

export type SourceCatalog = ReadonlyData<
  Pick<ContractIR, "sources" | "schemas">
>;

export type ExplicitSelection = Pick<
  EndpointConfig,
  "id" | "resourceId" | "source" | "domain" | "name" | "execution" | "response"
> &
  Required<Pick<EndpointConfig, "query">> & { readonly policyRef: string };

export type OperationFinding = Readonly<{
  // This is the catalog tuple ID, not the document's operationId annotation.
  operationId: string;
  diagnostic: ReadonlyData<Diagnostic>;
}>;

export type NormalizedCatalog = Readonly<{
  catalog: SourceCatalog;
  operationFindings: readonly OperationFinding[];
}>;

export type Result<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly diagnostics: readonly Diagnostic[];
    }
  | { readonly ok: false; readonly diagnostics: readonly Diagnostic[] };

export type Normalize = (input: ResolvedInput) => Result<NormalizedCatalog>;

export type Select = (
  catalog: SourceCatalog,
  explicitSelections: readonly ExplicitSelection[],
  operationFindings: readonly OperationFinding[],
) => Result<ContractIR>;

export function operationIdentity(
  resourceId: string,
  method: HttpMethod,
  exactPath: string,
) {
  return JSON.stringify([resourceId, method, exactPath]);
}

export function schemaIdentity(
  resourceId: string,
  documentId: string,
  pointer: Pointer,
) {
  return JSON.stringify([resourceId, documentId, pointer]);
}
