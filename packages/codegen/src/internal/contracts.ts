import type { ContractIR, Diagnostic } from "@frontspan/core";

export type GenerationInput = Readonly<{
  ir: Readonly<ContractIR>;
  generatedRoot: string;
}>;
export type Owner = readonly ["endpoint" | "schema" | "domain", string];
export type PlannedArtifact = Readonly<{
  path: string;
  kind:
    | "types"
    | "barrel"
    | "schemas"
    | "service"
    | "queries"
    | "mutations"
    | "query-scope";
  owners: readonly Owner[];
  dependencies: readonly string[];
}>;
export type PlannedSymbol = Readonly<{
  owner: Owner;
  role:
    | "model"
    | "input"
    | "data"
    | "namespace"
    | "model-schema"
    | "input-schema"
    | "data-schema"
    | "service"
    | "query-scope"
    | "query-scope-internal"
    | "query-key"
    | "query-options"
    | "query-hook"
    | "query-fetch"
    | "mutation-options"
    | "mutation-hook";
  exportName: string;
  path: string;
}>;
export type ResolvedPlan = Readonly<{
  planVersion: 1;
  inputDigest: string;
  artifacts: readonly PlannedArtifact[];
  symbols: readonly PlannedSymbol[];
}>;
export type TextDraft = Readonly<{ path: string; content: string }>;
export type Artifact = PlannedArtifact &
  Readonly<{ content: string; digest: string }>;
export type Outcome<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly diagnostics: readonly Diagnostic[];
    }
  | { readonly ok: false; readonly diagnostics: readonly Diagnostic[] };
