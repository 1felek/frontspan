import { finalizeArtifacts } from "../artifacts/index.js";
import type {
  Artifact,
  GenerationInput,
  Outcome,
} from "../internal/contracts.js";
import { planDirectServices } from "../plan/index.js";
import { emitTypeArtifacts } from "../types/index.js";
import type { DirectServiceAdmission } from "./admission.js";
import { renderDirectServices } from "./index.js";

/** Generate the selected direct services alongside their types and barrels as one result. */
export function generateDirectServices(
  input: GenerationInput,
  endpointIds: readonly string[],
  admissions: ReadonlyMap<string, DirectServiceAdmission>,
): Outcome<readonly Artifact[]> {
  const planned = planDirectServices(input, endpointIds, admissions);
  if (!planned.ok) return planned;
  const { typePlan, plan, targets } = planned.value;

  const services = renderDirectServices(input, typePlan, targets, admissions);
  if (!services.ok) return services;
  const typesAndBarrels = emitTypeArtifacts(input, plan);
  if (!typesAndBarrels.ok) return typesAndBarrels;
  return finalizeArtifacts(plan, [...typesAndBarrels.value, ...services.value]);
}
