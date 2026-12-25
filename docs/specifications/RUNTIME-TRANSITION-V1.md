# Immutable types-to-runtime transition v1

**Architecture only.** The [#126 decision](../decisions/ADR-017-018-020-sprint-07-transition.md) amends [Configuration](CONFIGURATION-V1.md), [Codegen](CODEGEN-V1.md), [Sync](SYNC-V1.md) and [CLI](CLI-STUDIO-V1.md) only for this private transition. Nothing here enables the command or approves a provider, dependency, implementation, network request or merge.

## Two configurations, one operation

Preserve the independently accepted immutable [#107 app revision](../testing/SPRINT-06-ADOPTION.md) and its complete original capture. Work only in an isolated copy at that revision. The app owner stages candidate authored configuration and the canonical snapshot, never the generated targets or lock. Keep both snapshots. Never build from the intermediate state. Validate original and current authored and effective configuration independently, each against its own capture and selection. Never infer acceptance or historical values from the current tree.

- Keep one local Swagger 2.0 file, one resource and domain `widgets`, endpoint `widgets.read`, name `readWidget`, operation ID `JSON.stringify(["widgets","GET","/widgets/{id}"])`. Require unchanged raw and source pins. The original admitted document must explicitly declare `basePath: "/"`. [Producer capture](../../scripts/installed-producer/producer.mjs) defaults a missing value to `/`; that result alone is insufficient.
- Only anonymous `GET /widgets/{id}`, required string path parameter `id`, no query or body, one `application/json` 200 response, closed `Widget` with only required string `id`. Reject other shapes. No profile, preset, path, name, contract or mapping change.
- From destination-free `types-only` allow only `modules.validation` on, `execution.mode` set to `direct`, strict input and data validation, zero retries and required anonymous resource settings. Require legitimate distinct `upstream.baseUrl` and `direct.publicBaseUrl` references, no authentication and explicit `direct.allowed: true`. No placeholders, caller destinations or Swagger-derived URLs. Eligibility is not authority.
- Both sides require exact installed toolchain `{frontspan:"0.0.0",parser:"1.5.0",emitter:"0.0.0",formatter:"0.0.0"}` and unchanged emitter and output normalization. No version migration. Stop for separate review on drift.

## Private handoff records

Closed records, not public types or new lock fields. The notation below names fields and collections; `mode` is the replay profile (`types` or `validated-services`), not the authored execution mode. Use existing `canonicalJson`, UTF-8 and SHA-256 (`sha256:` and 64 lowercase hex digits), sorted keys and explicit null for absence. Hash file bytes without normalization.

```text
Capture = {revision, files: Record<projectRelativePath, {size,digest}>}
Side = {authoredRevision, capture: Capture, packages: Packages,
        configDigest, policyDigest, toolchain, rawDigest, snapshotDigest,
        sourceDigest, exposedDigest, typePlanInputDigest, finalPlanInputDigest,
        generationInputDigest, lockDigest, endpointId, resourceId,
        sourceOperationId, generatedRoot, mode,
        artifacts: Record<path,{kind,owners,digest}>, publicSurfaceDigest}
Packages = {producerCommit, appRevision, appManifestDigest, packageLockDigest,
            nodeVersion, npmVersion, carrierEntryDigest,
            entries: Record<physicalRelativePackagePath,Package>}
Package = {name, version, manifestDigest, archiveDigest, installedTreeDigest,
           dependencies: Record<dependencyName,physicalRelativePackagePath>,
           files: Record<memberPath,{kind,length,digest | allowedBinLinkTarget}>,
           licenseAndNoticeDigests}
Transition = {version:1, projectBinding, baseline: Side, candidate: Side,
              admissionDigest, classification, changes, impactedEndpoints,
              impactedArtifacts, artifacts,
              operations:[{path,action,beforeDigest,afterDigest}],
              parentBindings, writerStateDigest, planDigest}
```

`capture.revision` is the Core config revision; `authoredRevision` is the Core Sync authored revision. Each file map covers exactly that role’s authored root, resource and endpoint files, raw contract, staged snapshot, lock and generated files. Candidate lock and output are computed in memory; the other candidate inputs come from the live copy. Compare original owned files and lock to live before-images and original raw bytes to candidate bytes.

Supply detached exact bytes in a private digest-to-bytes map outside plan JSON. Resolve every reference and verify sizes and hashes before parsing, without path fallback. Reject duplicate or missing keys, unsafe or noncanonical paths, conflicting lengths, excess material and violations of existing limits. Bind both file maps and both package inventories in the plan. Keep project identities, private bytes, plan and receipt out of portable v1 data.

### Installed inputs

Require a separately approved private standalone CLI: verify the physical `node_modules/.bin/frontspan` link to `@frontspan/cli/bin/frontspan.mjs` in the installed tree. Use existing producer co-emission, not deep imports. For each role retain exact app manifest and npm lock bytes plus package evidence outside generated ownership. Bind exact Node/npm versions, producer commit, app revision, carrier entry and the entire frozen graph. Sort entries by physical relative package path, not name. Bind every archive, manifest, dependency edge to its installed path, relative member kind and length, byte digest or explicitly allowed bin link target, license and notice inventory and canonical installed tree digest.

Recheck physical installation including CLI/Core, bundled `js-yaml@5.5.0`, `argparse@3.0.4`, `jsonschema@1.5.0`, exact Swagger and Draft 4 bytes and all [producer assets and notices](../../scripts/installed-producer/package.py). Distinguish changed carriers by archive and installed bytes even at `0.0.0`. Preserve unrelated app packages. Only the candidate app adds private `@frontspan/http@0.0.0` and proposed `zod@4.6.7` (`zod/v4`), subject to separate full closure and license approval. The CLI never installs them.

## Independent evidence before rendering

The required internal installed composition port is `capture({phase,projectBinding,endpointId,planDigest})`. It returns detached, authenticated current baseline capture, approved inventories, operation authority and, for apply, independently approved exact plan identity. It must establish scope, validity, currency and non-revocation offline at every use. Consult it afresh for preview, snapshot export, prepare, locked recapture and offline check. Pass null before planning and the exact digest for prepare and locked apply. Export requires only baseline and selection scope; check requires an independently accepted candidate capture. Reject missing, expired, revoked, stale, forged or mismatched decisions.

No adapter is established. No public provider flag, arbitrary plugin, local proof store, new issuer or fallback. Stop before validated rendering unless #128 identifies an approved existing provider and affirmative pre-render grant. Neither Swagger, editable configuration, fixture, hash, generated bytes, local consent nor Sync acceptance grants authority.

Require [DirectServiceAuthority](../../packages/codegen/src/services/admission.ts) with independently current `policyDigest` equal to the recomputed candidate policy pin and `admissions` keyed only by `widgets.read`. Hash the canonical single admission as `admissionDigest`:

```text
{inputDigest: candidate.typePlanInputDigest,
 operationDigest: directOperationDigest(selectedIR, endpoint),
 policyDigest: candidate.policyDigest, policyRef: "widgets.read",
 access: "public-direct",
 source: {resourceId:"widgets", operationId:sourceOperationId,
          method:"GET", path:"/widgets/{id}", swaggerBasePath:"/"},
 mandatoryChecks:"input-and-json-data"}
```

Verify the exact policy reference, tuple ID and explicit Swagger root independently. Bind approved inputs and admission, not volatile proof material or approval of the plan digest itself.

## Replay and compatibility

1. Recompute `offlineReplayPins` separately. First run [regeneratePinned](../../packages/codegen/src/sync/regenerate.ts) on the accepted `types` baseline. Require exact replay bytes and `matchesAuthoredEndpoint` for each role. Baseline type and final planner input digests coincide.
2. Sandbox-select the unchanged source with the pinned importer. Require explicit root evidence, byte equality of canonical projection and staged candidate snapshot, [verifySnapshot](../../packages/codegen/src/sync/snapshot.ts) and equality of selected IR. Plan types first. Use `typePlan.inputDigest` for admission, never the final validated plan digest.
3. Only after current admission, run [renderValidatedServiceGeneration](../../packages/codegen/src/schemas/generate.ts) on verified selected IR with `endpointIds:["widgets.read"]`. Use the final plan and finalized artifacts. Recompute, never patch, snapshot, exposed, ownership and lock pins. Follow [first-generation lock assembly](../../packages/codegen/src/sync/first-generation.ts): `lockVersion`, `irVersion` and `configSchemaVersion` all 1, exact toolchain, policy digest, `generationInputDigest(settings,finalPlan)`, `resources` keyed by resource ID with verified `resourcePin`, `endpoints` from verified `endpointPins` and `artifacts` by path via `artifactPin`. Encode `canonicalJson` plus one LF. Independently replay `validated-services` and compare exact bytes.
4. Run [compareSync](../../packages/codegen/src/sync/diff.ts) on both verified replay evidence sets with their own canonical context digests. Bind its full result: classification, ordered changes, impacted endpoints and artifacts, and artifact deltas (`Transition.artifacts`). Bind each side’s digest of the observed public surface. Require measured `review-required` for precisely this execution change; reject invalid, breaking, unexplained or other results. No source or type signature change.

Only these files under `src/generated` are eligible:

- `widgets/types.ts` (`types`): byte-identical. Preserve `Widget`, `ReadWidgetInput`, `ReadWidgetData` and prior import paths.
- `index.ts` and `widgets/index.ts` (`barrel`): only planned reexports and namespace linkage.
- Create `widgets/schemas.ts` (`schemas`): `WidgetSchema`, `ReadWidgetInputSchema`, `ReadWidgetDataSchema`.
- Create `widgets/service.ts` (`service`): `bindReadWidget` depends on types and schemas and uses static `safeParse` input and data checks. No validator override.

```ts
declare function bindReadWidget(
  binding: Readonly<{ origin: string }>,
  fetchImpl?: typeof globalThis.fetch,
): (
  input: ReadWidgetInput,
  options?: RequestOptions,
) => Promise<ApiResponse<ReadWidgetData>>;
```

This is the required signature, not verified output. Confirm with the existing emitter and strict consumer tests or stop for design revision. Only trusted app composition supplies the fixed origin via `bindReadWidget({origin})`. No production Fetch injection.

## Private command

`frontspan enable-runtime --endpoint widgets.read` defaults to a read-only preview. Require exactly that selection. Modes are mutually exclusive; unknown options, conflicts, stale or unavailable inputs refuse. Redact diagnostics. Do not change `generate` or expose general Sync.

- `--snapshot` emits only canonical candidate bytes on stdout for explicit owner staging. It never renders services or writes the project.
- `--apply` previews again. Require prior independent approval of the resulting exact plan and interactive terminal consent. Neither substitutes for the other.
- `--check` replays the accepted candidate and verifies ownership offline without writes; a matching lock alone is insufficient.
- `--recover` previews the exact eligible recovery action and requires separate terminal consent. It does not require renewed rendering or dispatch authority.

Bracket read-only generation observations with writer-state checks. Refuse busy, pending or ambiguous state; recovery has its own eligibility checks below.

## Core transaction and recovery

Dedicated private Core admission derives the full path union from both verified locks. Sort paths lexically with `frontspan/frontspan.lock.json` last. Create only service and schemas with null before-images. Update only exact owned before-images, including the existing lock. Record unchanged files with equal pins and skip their writes. No deletes. Reject links, unsafe parents, missing, modified, extra or unowned files, occupied creates and races.

Bind Core physical `projectBinding` and observed parent identities per operation path including the lock. `writerStateDigest` hashes canonical `{projectBinding,parentBindings,targets,foreignWriterState:"clear"}`. Each target is null or `{identity,digest}` using Core safe file identity, not just a pathname. Bind initial identities. Require no foreign custody, journal, claim or mutex. Compute `planDigest` over canonical Transition excluding only `planDigest`. Verify independent approval against that result.

1. Refuse prior custody or pending legacy state. After approval and consent, before project mutation, durably retain the original authenticated `runtime-transition` v1 receipt bound to project and plan in exclusive per-physical-checkout custody outside the tree. Require owner-only directory and file, exclusive creation, file and parent sync.
2. Under the shared exclusive mutex, recheck identity and claim once before staging. Recapture both input sets, current authority and approval, installed pins, ownership, absences, parents and writer state. Exclude only authenticated own transient state. Recompute and compare the exact approved plan. Abort on drift. All writers must block foreign transactions. Keep distinct authenticated journal kind and receipt; preserve legacy decoders and reject cross-kind use.
3. Reuse staged journal operations and durable lock-last ordering. No multi-file atomicity guarantee. Never infer commit from output equality.
4. Only an interrupted **apply** eligible under [Core journal invariants](../../packages/core/src/sync-journal.mjs#L915-L976) permits authenticated recovery preview and a new exclusive recovery claim. Bind preview to state digest and action. Recheck under exclusive claim: original receipt and custody identity, dead owner, project, authenticated journal, identities, current target prefix and exact preview state. Discard verified unused staging, roll back a verified uncommitted prefix, or clean up committed state only.
5. Remove claim then exact original receipt only after verified completion and cleanup or an authenticated receipt-bound pre-staging abort. A retained recovery guard blocks preview and execution with `TX_BUSY`. **Interrupted recovery, interrupted rollback or uncertain recovery cleanup is manual.** Preserve custody, guard and evidence. Never reclaim the guard, infer eligibility from owner death alone, resume automatically or delete evidence.

Stop for manual inspection on pre-journal crash, missing or replaced custody (even identical bytes), competing owner, ambiguous links including two-link cuts, unknown commit, uncertain release or interrupted cleanup without proof. Retain evidence; never retry automatically. Rollback restores only writer-owned bytes. Restore matching authored inputs separately from the preserved revision in a fresh copy without overwriting user changes. Revert a completed transition through coherent reviewed Git revert.

## Verification and handoff

**Required future tests, not results.** On reviewed macOS run both installed Node/npm pairs `24.22.3/11.19.1` and `26.13.1/11.20.0` using synthetic fixtures:

- Repeat installed capture, preview, replay, apply and check. Compare portable bytes and pins deterministically; distinguish physical identities across copies. Preserve types-only behavior, [#86 known answers](https://github.com/1felek/frontspan/issues/86), offline Sync, legacy receipts and handwritten bytes. Strictly typecheck old imports and new exports, test invalid input and malformed data rejection, and build the coherent app.
- Exercise every refusal above. Corrupt or omit capture bytes, lengths, identities, source root, selection, schema, policy, toolchain, package edges, assets, notices and bin links. Test changed carrier at equal version, stale or revoked decisions at every phase, wrong planner digest, unexplained exports, missing terminal, declined consent and stale approval. Assert no unauthorized render, write, install or network access.
- Race config, Sync and first-generation writers against transition and recovery. Change targets, parents, custody and recovery state between preview and execution. Test cross-kind receipts, pre-journal crash, verified abort, staging, each apply prefix, lock, decision and release cuts. Distinguish eligible discard, rollback and cleanup from ambiguous cuts.
- Separately interrupt after recovery claim, during rollback, discard and cleanup. Assert `TX_BUSY` for retained guards on both preview and execution, unchanged bytes on refusal and retained evidence on ambiguous cuts. Never test by reclaiming a guard.

[Entry stabilization](https://github.com/1felek/frontspan/issues/124) and explicit implementation authorization remain separate. [#128](https://github.com/1felek/frontspan/issues/128) must first identify an approved existing offline provider and pre-render grant. [#127](https://github.com/1felek/frontspan/issues/127) requires separate carrier/API and dependency/license approvals; return the exact Transition, private captures, package evidence and generated bytes to #128. Require independent review and explicit maintainer approval for sensitive heads. No local approval promotes itself to runtime authority.

Before [#108](https://github.com/1felek/frontspan/issues/108), require both #127 and #128 accepted and separate final review of those exact bytes and environment: maintainer and operator/target-owner authorization, fixed HTTPS destination and method/path, browser origin, TLS, connection-bound DNS/destination enforcement or approved equivalent, CORS and security approval under [ADR-019](../decisions/ADR-019-http-query-security-v1.md). Follow the [HTTP handoff](../testing/SPRINT-06-HTTP-PREP.md) for production-browser success, malformed responses, cancellation, timeout, normalized errors, no credentials, redirects or retries, and client bundle inspection. No dispatch is authorized here.
