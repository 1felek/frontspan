// Type and barrel emitters for planned artifacts. Pure: no I/O, no name or
// path allocation, and no partial output when any diagnostic is reported.
//
// Static type limits (runtime validation is a separate, gated slice):
// - `integer` and `number` both become `number`; int64 precision and
//   integer-ness, string/number/array constraints and formats are not typed.
// - `oneOf` becomes a union; exclusivity and discriminator checks are runtime.
// - TypeScript object types are structurally open: `additionalProperties`
//   absent, `true` and `false` render alike when properties are declared.
//   A schema-valued index signature also admits the declared property types
//   (and `undefined` when any property is optional), as TypeScript requires.
//   Intersections involving closed objects or schema-valued additional keys at
//   the same value are rejected: structural intersections cannot combine those restrictions.
// - Optional means "may be absent" (`k?: T`); nullable means `T | null`.
//   Under `exactOptionalPropertyTypes: false` consumers may also pass
//   `undefined` for an optional property.
// - Unsupported selected semantics fail with a `generate` diagnostic; nothing
//   is widened to `any`.
import { renderBarrelArtifacts } from "../barrels/index.js";
import type {
  GenerationInput,
  Outcome,
  ResolvedPlan,
  TextDraft,
} from "../internal/contracts.js";
import { renderTypesArtifacts } from "./artifacts.js";
import { Findings } from "./diagnostics.js";
import { indexPlan } from "./plan-index.js";
import { compare } from "./syntax.js";

type Render = typeof renderTypesArtifacts;

function run(
  input: GenerationInput,
  plan: ResolvedPlan,
  renderers: readonly Render[],
): Outcome<readonly TextDraft[]> {
  const findings = new Findings();
  const index = indexPlan(input, plan, findings.report);
  const drafts: TextDraft[] = [];
  if (index !== undefined)
    for (const render of renderers)
      drafts.push(...render(index, findings.report));
  if (findings.failed) return { ok: false, diagnostics: findings.list() };
  drafts.sort((a, b) => compare(a.path, b.path));
  return { ok: true, value: drafts, diagnostics: [] };
}

/** Render only the planned `types` artifacts. */
export function renderTypes(
  input: GenerationInput,
  plan: ResolvedPlan,
): Outcome<readonly TextDraft[]> {
  return run(input, plan, [renderTypesArtifacts]);
}

/** Render only the planned barrel artifacts. */
export function renderBarrels(
  input: GenerationInput,
  plan: ResolvedPlan,
): Outcome<readonly TextDraft[]> {
  return run(input, plan, [renderBarrelArtifacts]);
}

/** Render every planned `types` and `barrel` artifact: one draft per path. */
export function emitTypeArtifacts(
  input: GenerationInput,
  plan: ResolvedPlan,
): Outcome<readonly TextDraft[]> {
  return run(input, plan, [renderTypesArtifacts, renderBarrelArtifacts]);
}
