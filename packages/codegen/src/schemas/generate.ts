import { finalizeArtifacts } from "../artifacts/index.js";
import type {
  Artifact,
  GenerationInput,
  Outcome,
  ResolvedPlan,
  TextDraft,
} from "../internal/contracts.js";
import { planDirectServices } from "../plan/index.js";
import { addSchemaArtifacts, planSchemaGeneration } from "../plan/schemas.js";
import { renderDirectServices } from "../services/index.js";
import type { DirectServiceAuthority } from "../services/admission.js";
import { emitTypeArtifacts } from "../types/index.js";
import { emitSchemaArtifacts } from "./index.js";

/** Generate the opted-in validators and their types/barrels together, never a partial graph. */
export function generateSchemas(
  input: GenerationInput,
): Outcome<readonly Artifact[]> {
  const result = renderSchemaGeneration(input);
  return result.ok ? { ...result, value: result.value.artifacts } : result;
}

export function renderSchemaGeneration(input: GenerationInput) {
  return render(planSchemaGeneration(input), input);
}

/** Generate services and their mandatory validator inventory as one terminal outcome. */
export function generateValidatedDirectServices(
  input: GenerationInput,
  endpointIds: readonly string[],
  authority: DirectServiceAuthority,
): Outcome<readonly Artifact[]> {
  const result = renderValidatedServiceGeneration(
    input,
    endpointIds,
    authority,
  );
  return result.ok ? { ...result, value: result.value.artifacts } : result;
}

export function renderValidatedServiceGeneration(
  input: GenerationInput,
  endpointIds: readonly string[],
  authority: DirectServiceAuthority,
) {
  const direct = planDirectServices(input, endpointIds, authority);
  if (!direct.ok) return direct;
  const { plan, typePlan, targets } = direct.value;
  const planned = addSchemaArtifacts(input, plan);
  if (!planned.ok) return planned;
  const services = renderDirectServices(
    input,
    typePlan,
    targets,
    authority,
    planned.value.plan,
  );
  if (!services.ok) return services;
  return render(planned, input, services.value);
}

function render(
  planned: ReturnType<typeof planSchemaGeneration>,
  input: GenerationInput,
  services: readonly TextDraft[] = [],
): Outcome<{ plan: ResolvedPlan; artifacts: readonly Artifact[] }> {
  if (!planned.ok) return planned;
  const { plan, bindings } = planned.value;
  const validators = emitSchemaArtifacts(input, bindings);
  if (!validators.ok) return validators;
  const types = emitTypeArtifacts(input, plan);
  if (!types.ok) return types;
  const finalized = finalizeArtifacts(plan, [
    ...types.value,
    ...validators.value,
    ...services,
  ]);
  return finalized.ok
    ? { ...finalized, value: { plan, artifacts: finalized.value } }
    : finalized;
}
