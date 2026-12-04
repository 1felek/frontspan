import { finalizeArtifacts } from "../artifacts/index.js";
import type {
  Artifact,
  GenerationInput,
  Outcome,
} from "../internal/contracts.js";
import { planSchemaGeneration } from "../plan/schemas.js";
import { emitTypeArtifacts } from "../types/index.js";
import { emitSchemaArtifacts } from "./index.js";

/** Generate the opted-in validators and their types/barrels together, never a partial graph. */
export function generateSchemas(
  input: GenerationInput,
): Outcome<readonly Artifact[]> {
  const planned = planSchemaGeneration(input);
  if (!planned.ok) return planned;
  const { plan, bindings } = planned.value;
  const validators = emitSchemaArtifacts(input, bindings);
  if (!validators.ok) return validators;
  const types = emitTypeArtifacts(input, plan);
  if (!types.ok) return types;
  return finalizeArtifacts(plan, [...types.value, ...validators.value]);
}
