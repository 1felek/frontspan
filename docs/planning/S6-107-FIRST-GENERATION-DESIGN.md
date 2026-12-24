# S6-03 / #107 — Installed offline first generation

**Superseded in part.** This records the original design. The private implementation differs: it compares the raw contract digest before decoding, uses destination-free `types-only` configuration, and offers a separate local-consent CLI. See [Configuration v1](../specifications/CONFIGURATION-V1.md#107-offline-types-only-configuration), the [Core handoff](S6-107-CORE-HANDOFF.md) and the [standalone runbook](../../scripts/first-generation-local/README.md). The pilot staging script reads the JSON blocks below, so keep them unchanged.

**Design draft and isolated feasibility only.** Code baseline: `9bca12d89e8e32ab802d2b8d38999738cc2c61b3`. The [#106 adoption candidate](https://github.com/1felek/frontspan/tree/49d5bbe3d0748eb6c0440a453fed47395c9cdc32/fixtures/projects/existing-next-integration), not an approved #107 handoff, shows `north-quay-supply-catalog` with the #105 packed Core and CLI, npm, the existing Next.js App Router app, and a v1 config with only `schemaVersion` and `project`. No selected resource, generated baseline, source/snapshot authority, or installable generator is established by #106. Design approval does not authorize production implementation, permanent exports or write semantics, or merge.

## Proposed workflow and minimal #106 delta

One installed Node-only CLI surface: `generate` (preview), `generate --apply --approve <digest>` (explicit first creation), and `generate --check` (read-only accepted-baseline check). Require an explicit root and one authored endpoint. The only application interface is the generated TypeScript source, starting with types and barrels. Nothing runs the operation or installs packages. No new package, public Codegen/Core export, project callback or private import by the consumer. [ADR-018](../decisions/ADR-018-codegen-sync-v1.md) and [Codegen v1](../specifications/CODEGEN-V1.md) remain normative; this is not a Sync transition from a fictitious baseline.

```sh
./node_modules/.bin/frontspan validate --cwd .
./node_modules/.bin/frontspan generate --cwd . --endpoint widgets.read
./node_modules/.bin/frontspan generate --cwd . --endpoint widgets.read --apply --approve "$FIRST_PLAN_DIGEST" --receipt-file "$RECOVERY_RECEIPT"
./node_modules/.bin/frontspan generate --cwd . --endpoint widgets.read --check
```

These generation forms are proposed. Set `FIRST_PLAN_DIGEST` to the prior preview digest from this checkout and `RECOVERY_RECEIPT` to an unused absolute path outside it. The digest is not proof of authority. Reject conflicting modes or approval flags outside apply. Preview/prepare write nothing to the project; `--check` never imports Swagger or requests a candidate. Missing proof, stale state and conflicts refuse with a redacted diagnostic and no applicable digest. Repeat after accepted, verified completion returns `clean` without a plan; repeat apply never rewrites even matching files. Until an accepted-baseline capture is supplied, report that check authority is unavailable, not `clean`. Recovery is an explicit exceptional workflow, not a default retry. No Sync or restore flags on this command.

Preserve #106’s npm workflow and existing app dependencies, scripts and configuration. If separately approved, use the verified replacement pilot CLI artifact and let npm record its new integrity; retain the other verified archives unless the reviewed producer contract changes them. In #106’s root config add only `modules.codegen: true`; add the one resource, endpoint, and local synthetic contract below. No preset or profile override. Keep the stock default generated root. The stock loader enumerates **directories** under `frontspan/endpoints` before reading JSON, so the nested endpoint path is required. `.invalid` literals satisfy authored direct-config requirements (distinct URLs and explicit eligibility); they are not usable targets or runtime admission.

`frontspan.config.json`:

```json
{
  "schemaVersion": 1,
  "project": { "name": "north-quay-supply-catalog" },
  "modules": { "codegen": true }
}
```

`frontspan/resources/widgets.json`:

```json
{
  "schemaVersion": 1,
  "id": "widgets",
  "kind": "http",
  "contract": {
    "kind": "file",
    "path": "frontspan/contracts/widgets.swagger.json"
  },
  "upstream": {
    "baseUrl": {
      "kind": "literal",
      "value": "https://upstream.example.invalid"
    },
    "auth": { "kind": "none" }
  },
  "direct": {
    "allowed": true,
    "publicBaseUrl": {
      "kind": "literal",
      "value": "https://public.example.invalid"
    }
  }
}
```

`frontspan/endpoints/widgets/read.json`:

```json
{
  "schemaVersion": 1,
  "id": "widgets.read",
  "resourceId": "widgets",
  "source": { "method": "GET", "path": "/widgets/{id}" },
  "domain": "widgets",
  "name": "readWidget",
  "execution": { "mode": "direct" },
  "response": { "kind": "data" },
  "query": { "kind": "none" }
}
```

`frontspan/contracts/widgets.swagger.json` (synthetic design example; a future grant must name the exact reviewed bytes):

```json
{
  "swagger": "2.0",
  "info": { "title": "Widget pilot", "version": "1.0.0" },
  "basePath": "/",
  "produces": ["application/json"],
  "paths": {
    "/widgets/{id}": {
      "get": {
        "parameters": [
          { "name": "id", "in": "path", "required": true, "type": "string" }
        ],
        "responses": {
          "200": {
            "description": "Widget",
            "schema": { "$ref": "#/definitions/Widget" }
          }
        }
      }
    },
    "/unrelated": {
      "get": {
        "responses": {
          "200": { "description": "Unrelated", "schema": { "type": "string" } }
        }
      }
    }
  },
  "definitions": {
    "Widget": {
      "type": "object",
      "required": ["id"],
      "properties": { "id": { "type": "string" } },
      "additionalProperties": false
    }
  }
}
```

The configured source identity is `JSON.stringify(["widgets", "GET", "/widgets/{id}"])`, not a Swagger `operationId`. Default layout comes from [`config-service.ts`](../../packages/core/src/config-service.ts) and the [root](../../packages/core/src/schemas/root.schema.json), [resource](../../packages/core/src/schemas/resource.schema.json) and [endpoint](../../packages/core/src/schemas/endpoint.schema.json) schemas. Start with existing safe parent directories (`frontspan`, the configured directories, `src/generated`, `src/generated/widgets`, and `frontspan/contracts/.snapshots/widgets`); creating empty directories is manual setup, never plan/apply behavior. The reviewed handoff puts the independently authorized snapshot at `frontspan/contracts/.snapshots/widgets/<snapshot-sha256-hex>.json`. The authorized initial checkout has no `frontspan/frontspan.lock.json` or generated files. A missing lock on its own is not authorization.

The expected generated interface is `src/generated/widgets/index.ts` (domain barrel), supported by `src/generated/widgets/types.ts` and `src/generated/index.ts`. A handwritten `app/widget-input.ts` can use the same existing type naming as the [type consumer example](../../packages/codegen/test/fixtures/minimal.consumer.ts.txt):

```ts
import type { ReadWidgetInput } from "../src/generated/widgets/index.js";

export function widgetInput(id: string): ReadWidgetInput {
  return { path: { id } };
}
```

Add one handwritten import/use from `app/page.tsx` and run the existing `npm run build`. Keep the local inventory behavior and its module unchanged; this example does not switch inventory to an API. Neither the unrelated route nor its artifacts are part of the emitted API; full catalog evidence may still be present in the separately authorized snapshot. The app code stays outside the generated root.

## Authority and immutable handoff

Three gates are independent. None is wired for an installed generator at this base. If the coordinator cannot supply evidence through a reviewed trusted boundary, stop; this draft does not design its storage, distribution, or a provisioner.

| Gate                                                | Required evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Maintainer-authorized pilot inputs and producer** | Immutable handoff identifying the reviewed #106 app ref/tree, exact authored config/preset evidence and base policy pins, resource-relative Swagger path and **original byte** SHA-256, exact endpoint ID and source tuple, fixed-store canonical v1 **snapshot byte** SHA-256, generated root/profile, pinned toolchain, and exact producer ref, named archive digests and dependency integrity inventory. Record the maintainer’s authenticated decision and independent reviewer’s verdict against that evidence; re-review on changes. A bounded producer-side data grant may identify the permitted evidence, but its package digest is verified externally, never attested by that package itself. No approval from editable checkout data, env, CLI arguments or lock.                                                                                                                                                                                                      |
| **Authorized initial checkout and local intent**    | The trusted caller/operator verifies a fresh materialization of the reviewed initial app and exact authorized inputs, then binds explicit first-generation eligibility to that checkout's canonical root and filesystem identity. Require that eligibility independently of the observed absence of the lock. The trusted handoff must distinguish fresh eligibility from an in-flight or spent first attempt outside the checkout; record the attempt before mutation and bind recapture to it. A moved, previously committed or indistinguishable checkout is not eligible even if its lock disappears. After a noncommitted interruption require reconciliation and renewed trusted eligibility before any retry. If the installed command cannot enforce this without a new trust mechanism, keep it unavailable. The developer then explicitly approves the original root-bound preview digest. Neither the approval flag nor a reproducible payload is an eligibility grant. |
| **Accepted baseline for post-check**                | Obtain a trusted, independent **baseline-only** capture of the accepted exact lock/snapshot bytes and current replay settings for this project. Bind acceptance to the reviewed result and current scope. An on-disk lock, matching output, the first-generation grant, or an apply receipt does not supply that capture. `--check` delegates to the existing baseline-only replay and ownership semantics with no Swagger ingest, candidate capture, or apply authorization. Report `baseline-authority-unavailable` until this evidence exists, even immediately after a successful write.                                                                                                                                                                                                                                                                                                                                                                                       |

Approval is limited to the synthetic example’s reviewed successor, not all files under `frontspan/contracts`. Neither arbitrary path access nor generic offline approval is a feature. Do not ship source/snapshot content or receipt proof in the CLI, diagnostics or logs. Sanitized snapshots and generated types can still reveal names, literals, shapes and relationships; review them and keep non-public material, approval evidence and private transaction data in authorized custody. Never infer public disclosure permission from a digest or a successful render. Local copies of receipts stay outside the checkout and out of source control.

## Exact byte capture and plan

- **Before decoding:** Validate current Core config/profile, trusted scope and safe locator before reading the contract body. Use the real [`importSwaggerOffline`](../../packages/openapi/src/resolve/index.ts) path and its capable-host probe. It currently decodes its own bounded `readRoot()` capture before comparing to any external pin. Feasibility must introduce a private binding that checks the grant digest on that **same bounded capture before either decode or worker dispatch**, then passes those exact bytes to the existing validation stages. No separate pre-hash/reopen, optional trust gate, injected validator, or unsafe fallback. Use one local document, fragment-only refs and no reference roots. Run `normalize` and [`select`](../../packages/openapi/src/select/index.ts) with operation findings and the exact authored tuple.
- **Snapshot:** Safely read only the pre-positioned canonical v1 bytes at the derived fixed store path; verify the whole-file pin on the bounded capture before parse. Missing snapshot, mismatched pin, unsafe path or data that does not match the authorized import is a refusal at preview/prepare **and** on fresh locked recapture. Never substitute in-memory or newly projected bytes for a missing file. The normalized catalog, path-only base path, blocked operation IDs and selected endpoint need an independently verified deterministic projection to the existing sanitized v1 shape, with exact canonical equality to the supplied snapshot. [`verifySnapshot`](../../packages/codegen/src/sync/snapshot.ts) verifies input, not provenance or permission to publish. This projection is a private feasibility item, not a new snapshot format/export. It never writes the snapshot.
- **Portable bytes:** Render from the snapshot’s reconstructed selected IR using `planGeneration`, `emitTypeArtifacts` and `finalizeArtifacts`. Assemble the existing canonical v1 lock with raw/source/snapshot/exposed and generation/policy/toolchain pins and the finalized ownership map. Use existing `artifactPin` and `generationInputDigest` rules. [`regeneratePinned`](../../packages/codegen/src/sync/regenerate.ts) must replay the proposed lock to precisely the same bytes. The lock/artifacts are portable across equivalent authorized copies, with no machine paths, timestamps or local approval data.
- **Local exact plan:** Canonicalize with the existing [deterministic JSON serializer](../../packages/codegen/src/plan/canonical.ts), UTF-8 without BOM or trailing LF for the plan (the v1 lock retains its LF). Hash canonical text using SHA-256. Fix the field set below, reject unknown/missing fields and duplicates, use exact IDs and lower-case `sha256:` hex pins, sort unique artifact paths by the existing Codegen ordinal comparator and canonicalize owner tuples as in `artifactPin`. Use no floating clocks, random values or current-directory-dependent ordering in the plan. Root binding is an opaque digest of canonical root and Core project identity, not a real path in the report or tracked output.

| First-plan field                             | Bound value                                                                                                                         |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `kind`, `version`                            | `frontspan.first-generation-plan`, `1`; never a v1 Sync plan                                                                        |
| `authority`, `project`, `baseConfigRevision` | Verified immutable handoff/eligibility digest, local root binding, freshly captured Core revision before creation                   |
| `selection`                                  | Endpoint ID, resource ID, exact uppercase method and path, canonical source tuple, exposed digest                                   |
| `input`                                      | Exact resource-relative path and raw SHA-256, fixed snapshot path and whole-file SHA-256, normalized source digest                  |
| `generation`                                 | Codegen profile, generated root, exact toolchain, effective config/policy and generation-input digests                              |
| `lock`                                       | Fixed path `frontspan/frontspan.lock.json`, `before: absent`, opaque checked parent identity, and exact canonical next-lock SHA-256 |
| `artifacts`                                  | Complete ordered `{path, before: absent, parent, kind, owners, digest}` rows for finalized `.ts` outputs                            |

The under-lock callback reconstructs the same plan and compares to the **original** approved digest. Never approve the recomputed digest implicitly. Share no first-plan or grant logic with Sync’s digest/classification contract.

## Core ownership, concurrency and recovery

[`captureSyncConfig`/`snapshotState`](../../packages/core/src/config-plan.ts) can observe no lock; they do not authorize initialization. [`admit`/`prepareSyncApply`](../../packages/core/src/sync-transaction-api.ts) require an old lock and derive the full old/new artifact union. In [`sync-journal.mjs`](../../packages/core/src/sync-journal.mjs), `capture` and `decode` require a before and after image on the final lock entry. Do not weaken them. Propose a private, create-only admission: Core derives the entries from the verified lock and finalized bytes, exclusively creates the `.ts` artifacts under the configured root and creates the tracked lock last. Exact absence, safe existing parents and an empty generated tree (safe directories only) are required, within existing size/path bounds. No caller-supplied mutations, directory creation, adoption, replace/delete, or snapshot/config/source writes.

Keep the original in-process receipt for apply and durably retain its owner-only copy outside the project first, using exclusive no-follow creation; if receipt retention fails, do not apply. Under Core’s **single** project mutex shared with config and Sync, reverify authority and checkout identity, recapture authored/preset state, exact eligible input and fixed-store snapshot, and validate the original plan and target absence. Recheck parents and use checked no-clobber creation for each target (including lock); do not rely on a preflight alone. Recheck authored/source/snapshot pins before creating the lock, then coherent result and pins before publishing a verified terminal decision. Compare authored-only evidence separately from the composite revision that now legitimately includes the lock. The lock file’s existence is not the commit point. Local POSIX, same-filesystem staging and cooperating writers only; no multi-file atomicity, hostile-filesystem or power-loss guarantee.

Use a **distinct authenticated** first-generation receipt/journal kind and version (proposed `first-generation`, `1`), commitment and authentication domain; bind to project identity, purpose, exact plan/journal digest, expected absence and verified target identities. Keep config v1/Sync v2 decoding, receipt acceptance and state authentication unchanged. Recovery independently verifies original checkout, original receipt, owner liveness, journal, staging evidence and current target states; preview binds the requested action, decision/phase, verified prefix and observed identities/content to a state digest. Apply recovery only under exclusive claim on that exact digest. The retained receipt is a recovery credential, not source or baseline authority. No receipt reconstruction, unsafe lock cleanup or output-based inference.

| Observed state                                                                                                        | Required outcome                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Authorized initial checkout; stable safe parents, lock/targets absent, exact snapshot present; no pending state       | Read-only first preview; exact approved apply may proceed under the shared lock. Check cannot claim an accepted baseline.                                                                                                                                                                                                      |
| No first authority, missing/mismatched snapshot (including on locked recapture), drift, or occupied target/lock       | Refuse first creation, even for byte-identical targets. On under-lock refusal, release only this transaction's verified state before staging; preserve inputs and user files.                                                                                                                                                  |
| Any live, pending or ambiguous writer evidence                                                                        | It takes precedence over matching output/lock for preview, apply, **and check**. Report busy, recovery-required or manual; do not declare clean. For read-only check observe writer/project state before and after replay, refuse stale/uncertain observations, and do not acquire a writer lock or claim a coherent snapshot. |
| Authenticated interrupted transaction, no changes or verified uncommitted prefix (even if lock and all outputs exist) | Exact recovery discard/rollback only; remove only verified created identities in reverse order. No reattempt before reconciliation.                                                                                                                                                                                            |
| Verified terminal commit, cleanup incomplete                                                                          | `committed-cleanup-required`; exact authenticated cleanup only, no artifact rewriting or retry. Retain receipt until reconciled.                                                                                                                                                                                               |
| Missing/wrong receipt, divergent target, reappearing file, ambiguous cut or unsafe recovery claim                     | Manual inspection; preserve files and writer state. A byte match alone never permits removal.                                                                                                                                                                                                                                  |
| No pending state, trusted accepted baseline, replay and ownership match                                               | `clean` with no new first plan; never rewrite. A normal rollback after verified completion is a reviewed coherent Git revert, not journal recovery.                                                                                                                                                                            |

## Installed producer and verification gates

`launchArguments` in [`swagger-validator.mjs`](../../packages/openapi/src/resolve/swagger-validator.mjs) currently assumes the **workspace layout**: package-local modules, sibling Core with `dist/strict-json.js`, and an exact repository pnpm virtual-store layout plus pinned package roots. A stock #105 Core/CLI install does not satisfy it. Prove a private producer composition behind the existing CLI bin that supplies the worker/schema and exact dependency/license closure, resolves from the real installed artifact, and retains only exact read grants and existing network/write denial. No workspace fallback or enlarged permission roots, production changes, or new packages implied. If the existing toolchain cannot package the private importer, Codegen and narrowly composed Core admission without public subpaths, duplicated authority logic or permission changes, stop for review. Workspace evidence is not tarball evidence.

Preserve [Sync v1](../specifications/SYNC-V1.md), complete ownership union, separately trusted compatible opt-in or exact prior approval plus Git governance, and fresh both-role replay/authority recapture under the original digest. Preserve all three [#86 known answers](../../packages/codegen/test/sync/workflow.test.mjs), including breaking `sha256:92760cb24be0e40293da242eda2d8066c9ae078340050c06d304a9923dbac5bb`, split Codegen tests, recovery and negative controls, and [five-second IPC barriers](../../packages/codegen/test/sync/transaction-oracle.mjs). No first grant is a Sync provider. Original Swagger 2.0 JSON/YAML and the reviewed macOS sandbox only; use the existing [import ceilings](../decisions/ADR-017-sprint-02-import-addendum.md), validator budget and Core/replay limits (256 KiB per lock/snapshot and 8 MiB snapshot set); pilot lowers to one document. Linux #57 and Windows #58 are still separate MVP prerequisites. No remote ingest, new dialects, proxy/auth, Studio/native, snapshot redesign or publishing.

Later, on the reviewed candidate: prove archive/licensing closure and external `next build`; deterministic exact output in two roots; independent initial vs baseline authority; absent snapshot on recapture; pending state precedence even with byte-identical outputs; reciprocal writer exclusion; no-clobber and refusal paths; and all recovery outcomes in the matrix. Require exact-head CI and independent review before any separately approved implementation handoff.

### Read-only probe evidence (not installed feasibility)

On macOS 27.2.0 arm64 / Node 24.22.3, copied the pinned #106 app fixture to a disposable root and applied only the JSON/directory setup above. From the existing #106 workspace build, `node packages/cli/bin/frontspan.mjs validate --cwd <scratch-app> --json` returned `ok: true` with base profile and no diagnostics. Moving the endpoint to the old flat filename in the disposable root returned exit 2 / `CFG_INVALID_PATH`. The relevant Core, CLI, importer and Codegen source trees match the design base. A Node ESM probe invoked stock `loadConfig` and `loadEffectiveConfig`, then the actual sandboxed `importSwaggerOffline` → `normalize` → `select` → `planGeneration` → `emitTypeArtifacts` → `finalizeArtifacts` twice. It observed two source operations, selected only `widgets.read`, and found `ReadWidgetInput` in the barrel and no unrelated operation in the output. Both in-memory runs returned the same three artifacts and digests. Pre/post tree names and file hashes matched. This probes the real config and **raw selected IR** render only: it neither provisions a snapshot nor exercises authorized pinned replay, new CLI commands, installed worker packaging, recovery, or `next build`. Internal imports were limited to the probe, not used by the app.

### Runtime handoff and decisions for review

Types and barrels are the minimum #107 milestone. Hand off the immutable producer/app refs, selected tuple, exact accepted baseline and output pins to [#108](https://github.com/1felek/frontspan/issues/108). Neither the draft configuration nor types imply runtime admission. If types are written first, an admitted validated-service profile requires a **separate reviewed profile transition**; there is no such transition in this CLI design or automatic Sync migration. Alternatively, select the validated-service profile **before the first lock** only if its separate admission and packaging gates are already met, and review/pin that exact profile in the initial handoff. Both paths require independently approved `DirectServiceAuthority`, allowed target and validator evidence, and `@frontspan/http` and `zod/v4` from reviewed installs under [ADR-019](../decisions/ADR-019-http-query-security-v1.md). Do not run the sample URL or substitute a handwritten unvalidated fetch.

1. Can the coordinator and maintainer supply the immutable source/snapshot/producer evidence, checkout-specific eligibility and later baseline-only capture without creating a new trust service? Who verifies each record?
2. Can the installed worker and create-only Core admission be composed privately while retaining the exact permission, #86 and recovery invariants? Does the approved capture bind the bytes before decoding and again while locked?
3. Is types-first sufficient given that the later profile transition is separately blocked, or should the coordinator wait for admitted runtime evidence before allowing a first lock? Who owns that decision and the exact-head CI/review gate?
