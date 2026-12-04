import type { Diagnostic } from "@frontspan/core";
import { compare } from "./syntax.js";

export type Finding = Readonly<{
  code: string;
  message: string;
  endpointId?: string;
  schemaId?: string;
}>;

export type Report = (finding: Finding) => void;

/**
 * Collects terminal `generate` diagnostics. Messages are fixed text; identity
 * travels only in stable endpoint and schema IDs, never in paths or values.
 */
export class Findings {
  private readonly entries = new Map<string, Diagnostic>();

  readonly report: Report = ({ code, message, endpointId, schemaId }) => {
    const diagnostic: Diagnostic = {
      code,
      severity: "error",
      phase: "generate",
      message,
      ...(endpointId !== undefined && { endpointId }),
      ...(schemaId !== undefined && { schemaId }),
    };
    const key = JSON.stringify([
      code,
      endpointId ?? "",
      schemaId ?? "",
      message,
    ]);
    if (!this.entries.has(key)) this.entries.set(key, diagnostic);
  };

  get failed(): boolean {
    return this.entries.size > 0;
  }

  list(): Diagnostic[] {
    return [...this.entries]
      .sort(([a], [b]) => compare(a, b))
      .map(([, diagnostic]) => diagnostic);
  }
}
