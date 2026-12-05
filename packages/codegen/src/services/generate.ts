import { finalizeArtifacts } from "../artifacts/index.js";
import type {
  Artifact,
  GenerationInput,
  Outcome,
  ResolvedPlan,
} from "../internal/contracts.js";
import { planDirectServices } from "../plan/index.js";
import { emitTypeArtifacts } from "../types/index.js";
import type { DirectServiceAuthority } from "./admission.js";
import { renderDirectServices } from "./index.js";

/** Generate the selected direct services alongside their types and barrels as one result. */
export function renderServiceGeneration(
  input: GenerationInput,
  endpointIds: readonly string[],
  authority: DirectServiceAuthority,
): Outcome<{ plan: ResolvedPlan; artifacts: readonly Artifact[] }> {
  const planned = planDirectServices(input, endpointIds, authority);
  if (!planned.ok) return planned;
  const { typePlan, plan, targets } = planned.value;

  const services = renderDirectServices(input, typePlan, targets, authority);
  if (!services.ok) return services;
  const typesAndBarrels = emitTypeArtifacts(input, plan);
  if (!typesAndBarrels.ok) return typesAndBarrels;
  const finalized = finalizeArtifacts(plan, [
    ...typesAndBarrels.value,
    ...services.value,
  ]);
  return finalized.ok
    ? { ...finalized, value: { plan, artifacts: finalized.value } }
    : finalized;
}

export function generateDirectServices(
  input: GenerationInput,
  endpointIds: readonly string[],
  authority: DirectServiceAuthority,
): Outcome<readonly Artifact[]> {
  const result = renderServiceGeneration(input, endpointIds, authority);
  return result.ok ? { ...result, value: result.value.artifacts } : result;
}
