# S6-03 / #107 — Installed offline first generation

**Draft for independent design review and isolated feasibility only.** Baseline: `9bca12d89e8e32ab802d2b8d38999738cc2c61b3`. Maintainer permission to design and investigate is not approval to implement, ship a permanent public or write contract, or merge. [#106](https://github.com/1felek/frontspan/issues/106) supplies the external Next.js app and [#105](https://github.com/1felek/frontspan/issues/105) the verified Core/CLI installation baseline. The proposed commands below do not exist at this base.

## Decision proposed

One Node-only command group on the installed `frontspan` bin; one authored file resource and one authored endpoint in the pilot project; one fixed types-and-barrels profile. The only application interface is the generated source at the configured root. The application imports no importer, Codegen, writer, workspace files, or test helpers. No new package, public SDK, plugin, installer, remote source or runtime call. Prefer a single reviewed pilot CLI artifact over installing private workspace packages into the app.

This is **first ownership**, not a Sync transition from a fictitious baseline. Add a separate create-only Core admission with the same mutex, checked I/O, staging and verified recovery machinery. The existing v1 lock and snapshot formats stay unchanged. For feasibility, require one **already reviewed, pre-positioned canonical v1 snapshot** at the existing fixed store path. First generation consumes it read-only; it does not publish snapshots or manufacture an accepted baseline in advance. If no authorized party can supply that input as part of the reviewed pilot handoff, stop. The approved design scope does not imply approval to build a provisioner.

### Why the existing interfaces are not enough

- [ADR-018](../decisions/ADR-018-codegen-sync-v1.md), [Codegen v1](../specifications/CODEGEN-V1.md) and [Sync v1](../specifications/SYNC-V1.md) distinguish deterministic render, ownership, first generation, and exact-plan updates. The specifications do not make the proposed CLI real. `runCli` in [CLI](../../packages/cli/src/cli.ts) has no generation command; [OpenAPI](../../packages/openapi/package.json) and [Codegen](../../packages/codegen/package.json) have empty exports.
- [`regeneratePinned`](../../packages/codegen/src/sync/regenerate.ts) checks a supplied lock and sanitized snapshot set against independently current settings, then renders and verifies the complete manifest. It does not create a first lock. [`checkOfflineSync`, `prepareOfflineApply`, `applyOfflineSync`](../../packages/codegen/src/sync/workflow.ts) require a tracked old lock, authorized captures and, for check, matching on-disk owned files. Missing-baseline refusal is an existing control, not an error to suppress.
- [`inspectRevision`](../../packages/core/src/writer-api.ts) and [`captureSyncConfig`/`snapshotState`](../../packages/core/src/config-plan.ts) can capture config without a lock; that observation does not authorize creation. The config writer is for authored replacements. [`admit`/`prepareSyncApply`](../../packages/core/src/sync-transaction-api.ts) read and verify an existing lock, derive the full old/next artifact union and require independently supplied exact recapture. In [`sync-journal.mjs`](../../packages/core/src/sync-journal.mjs), `capture` and `decode` require a before and after image for the final lock entry, and `validatePaths` admits only generated `.ts` files before it. Do not change those rules for Sync or call a lower-level writer with fabricated evidence.

## Proposed installed workflow

Use the #106 external app, its existing package manager and its independently working `next build`. Retain the verified tarball install/lockfile practice from #105; no registry publication or install by the command. The reviewed pilot build has the bounded importer and generator as **development-only** implementation. Probe producer-side assembly with the existing toolchain: ship only necessary built code, worker, exact Swagger schema and exact approved dependencies/licenses, with worker/package resolution and its sandbox/Node permissions verified from an actual archive. No new package, public subpath, deep import by the app or CLI into another installed package, dynamic project code, workspace fallback, or test-only resolver. Keep Core the sole writer; the new admission requires a separately reviewed private producer composition. If existing build tooling cannot package that composition without widening the public surface or duplicating writer logic, report a packaging blocker rather than silently changing dependencies/exports.

Use one group, `frontspan generate`, with explicit subcommands. `--cwd` and `--endpoint` are required for generation/check/sync commands. Omitting the action or digest never writes. `--approve` means local intent for the prior exact preview, **not** source or review authority.

```sh
./node_modules/.bin/frontspan doctor --cwd .
./node_modules/.bin/frontspan validate --cwd .
./node_modules/.bin/frontspan generate preview --cwd . --endpoint widgets.read
./node_modules/.bin/frontspan generate apply --cwd . --endpoint widgets.read --approve <first-plan-digest>
./node_modules/.bin/frontspan generate check --cwd . --endpoint widgets.read
./node_modules/.bin/frontspan generate preview --cwd . --endpoint widgets.read
```

Replace `<first-plan-digest>` with the digest from the immediately preceding reviewed first-generation preview. After success, with unchanged inputs, preview reports `clean` and offers no write plan. Repeating `apply` never re-enters first admission: it returns `already-initialized` without writes (use `check` to confirm clean state). `check` is offline pinned replay and ownership verification; it does not read the original Swagger or imply there is no upstream/raw drift. If original Swagger is absent, distinguish that from a missing snapshot: checked replay requires configured safe layout and pinned bytes, not a re-import. Test the exact Core loader behavior for absent raw input before promising portability of a check-only checkout.

Reserve `generate sync-preview` and `generate sync-apply` for an **existing** baseline and independently available #86 role captures. For example, `frontspan generate sync-preview --cwd . --endpoint widgets.read` would delegate to `previewOfflineSync`. `sync-apply` is intentionally not enabled by the first-generation grant: it needs the existing intent and exact reviewed digest/authority gates. Return an explicit refusal if those providers are unavailable; never route `generate apply` into Sync or interpret a changed file as an approved candidate. Changing selection, config/policy scope, generated root, profile or toolchain is not pilot Sync. No migration or restore command in this draft.

Preview/check emit redacted action, status, digest where applicable, and relative generated paths; an optional versioned `--json` envelope should follow CLI conventions. Never emit raw contract, snapshot, secrets, absolute paths, or receipt proof. Propose exit `0` for clean/applied, `1` for read-only actionable preview/drift, `2` for invalid, unauthorized, conflict or unavailable; distinguish interrupted/committed-cleanup states by status and instruct recovery, never silent retry. A clean preview, a pinned check and a first-time write are separate outcomes.

### Concrete v1 configuration

Manually author the following three files. No new config keys, preset, or environment profile are required. Use base config; reject an implicit profile switch rather than inheriting an ambient one. The stock Core schemas and semantics apply (including distinct upstream and public URL references and explicit direct eligibility). The `.invalid` literals are deliberately inert; they are neither request targets for this workflow nor runtime admission. The minimum profile emits no runtime code.

`frontspan.config.json`:

```json
{
  "schemaVersion": 1,
  "project": { "name": "widget-pilot" },
  "modules": { "codegen": true }
}
```

`frontspan/resources/widgets.json`:

```json
{
  "schemaVersion": 1,
  "id": "widgets",
  "kind": "http",
  "contract": { "kind": "file", "path": "frontspan/contracts/widgets.swagger.json" },
  "upstream": {
    "baseUrl": { "kind": "literal", "value": "https://upstream.example.invalid" },
    "auth": { "kind": "none" }
  },
  "direct": {
    "allowed": true,
    "publicBaseUrl": { "kind": "literal", "value": "https://public.example.invalid" }
  }
}
```

`frontspan/endpoints/widgets.read.json`:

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
        "parameters": [{ "name": "id", "in": "path", "required": true, "type": "string" }],
        "responses": {
          "200": { "description": "Widget", "schema": { "$ref": "#/definitions/Widget" } }
        }
      }
    },
    "/unrelated": {
      "get": {
        "responses": { "200": { "description": "Unrelated", "schema": { "type": "string" } } }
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

The configured source identity is `JSON.stringify(["widgets", "GET", "/widgets/{id}"])`, not a Swagger `operationId`. Default layout comes from [`config-service.ts`](../../packages/core/src/config-service.ts) and the [root](../../packages/core/src/schemas/root.schema.json), [resource](../../packages/core/src/schemas/resource.schema.json) and [endpoint](../../packages/core/src/schemas/endpoint.schema.json) schemas. Start with existing safe parent directories (`frontspan`, the configured directories, `src/generated`, `src/generated/widgets`, and `frontspan/contracts/.snapshots/widgets`); creating empty directories is manual setup, never plan/apply behavior. The reviewed handoff puts the independently authorized snapshot at `frontspan/contracts/.snapshots/widgets/<snapshot-sha256-hex>.json`. Before preview there is **no** `frontspan/frontspan.lock.json` and no artifact at a planned path.

The expected generated interface is `src/generated/widgets/index.ts` (domain barrel), supported by `src/generated/widgets/types.ts` and `src/generated/index.ts`. A handwritten `src/widget-view.ts` can use the same existing type naming as the [type consumer example](../../packages/codegen/test/fixtures/minimal.consumer.ts.txt):

```ts
import type { ReadWidgetInput } from "./generated/widgets/index.js";

export function widgetInput(id: string): ReadWidgetInput {
  return { path: { id } };
}
```

Import `widgetInput` from an existing app module and run the app's `next build` script. Neither the unrelated route nor its artifacts are part of the emitted API; full catalog evidence may still be present in the separately authorized snapshot. The app code stays outside the generated root.

## Authority and deterministic evidence

1. **Separate scope approval, local intent, and recovery.** For feasibility only, propose one reviewed, data-only grant in the trusted producer assembly for one synthetic pilot input. The independently verified CLI artifact is already the trust boundary; this adds no service, credentials, signing infrastructure, GitHub call, or project-supplied verifier. The default without that grant is refusal. The grant pins the reviewed app/config inputs (including base profile and effective preset/policy state), exact resource-relative path and original SHA-256, endpoint ID and source tuple, canonical snapshot SHA-256, generated root/profile, pinned producer toolchain, and first-generation permission only. The independent review record binds the grant to the exact reviewed producer and app inputs. Do not ship the Swagger, snapshot, or generated app output in the CLI. Do not accept grant data from flags, environment, editable project files, a preset-evidence bundle, or the lock. This narrow pilot grant may be reproducible across clean copies of the **same reviewed inputs**; it is not attestation of user identity or a general source-authority solution. The local preview/approval and eventual receipt bind to the canonical project identity, so moving/replacing the checkout or replaying a local preview digest in a different checkout requires a fresh preview. The original exact digest remains fixed through apply.
2. **Validate the same bytes that were admitted.** Resolve the explicit root and validate authored/effective config using Core. Confirm grant scope and safe project-relative locator before a contract-body read. Use the production [`importSwaggerOffline`](../../packages/openapi/src/resolve/index.ts), not a caller-injected original validator. Feasibility must establish a private check of the digest on the importer’s own bounded root capture before decoding/validation; a separate pre-hash followed by an unrelated reopen is not evidence. For this pilot allow only a single document and in-document fragment refs, with no reference roots; refuse any file-spelled or remote ref. Use `normalize` and [`select`](../../packages/openapi/src/select/index.ts) with their required operation findings and the authored tuple. No network, URL/env resolution, dynamic code, or importer fallback.
3. **Compare original and pinned semantic evidence.** Project the normalized catalog (including path-only base path and blocked operation IDs) and selected endpoint to the existing sanitized v1 shape, and require exact canonical bytes to match the reviewed snapshot in the fixed store. `verifySnapshot` validates supplied bytes; it is not a production projection or provenance provider. The narrow deterministic importer-to-existing-shape projection is a feasibility item; do not reuse test fixture construction as product code or infer the full normalized contract from a raw or snapshot hash alone. Deny mismatches and do not repair inputs. Inspect and approve the snapshot contents independently; sanitization is not a confidentiality guarantee. Render only from the snapshot's reconstructed selected IR, so stripped metadata cannot affect regenerated bytes.
4. **Form the first plan entirely in memory.** Use `planGeneration`, `emitTypeArtifacts`, and `finalizeArtifacts` and the existing `artifactPin` / `generationInputDigest` rules. Assemble canonical v1 lock bytes (terminal LF) with exact snapshot/raw/source/exposed pins, current toolchain and config/policy digests, and the complete finalized ownership map. Verify the proposed lock by replaying via `regeneratePinned` and requiring the same manifest and bytes. No timestamps, machine paths or application source in artifacts or lock. Use a separate canonical first-plan domain, e.g. `frontspan.first-generation-plan.v1`, binding the trusted grant identity, Core revision, operation, original/snapshot pins, generation inputs, expected absence of the lock and sorted targets, and exact new lock/artifact pins. Bind the user-facing approval digest to the canonical root's local identity separately from reproducible artifact/lock bytes; do not store that identity in the tracked lock. Preview stability is per unchanged checkout; emitted bytes and lock must match across equivalent clean copies. Nonexistence or invalid input is not a Sync classification. A malformed, conflicting or unauthorized project gets no applicable digest.

## Create-only transaction and recovery

- **Admission.** The Core addition is a narrow trusted first-generation prepare operation, not a generic file writer. Accept narrowly typed recapture evidence for the first plan and finalized outputs. Core derives a create-only list from the canonical proposed lock: exactly the finalized `.ts` artifacts under the effective generated root, and the tracked lock last. It validates current config/policy binding, safe parents, protection/collision rules, exact existing snapshot bytes, expected absence and budget; it never accepts caller-defined write targets, directory operations, source/snapshot writes, replacements or deletes. Require no pre-existing files under the pilot generated root (empty safe directories are fine); bound the walk and recheck it before staging. Reject a pre-existing lock of any kind, symlinks, unsafe aliases, occupied outputs even if byte-identical, and dirty/ambiguous writer state. There is no adopt mode. Unrelated files outside the generated root and lock target stay untouched.
- **Prepare and apply.** Preview and prepare are read-only to the project. Keep the original prepare receipt in memory for apply, and retain its recovery copy before obtaining the lock. Use a user-selected receipt file outside the checkout, owner-only, exclusive no-follow create in an existing safe local parent, with durable retention before mutation; never overwrite an existing receipt or print its proof. In the example, the interactive command prompts for that path before writing; noninteractive apply must provide it explicitly (proposed `--receipt-file`). Refuse if retention is unavailable. Under the single Core project lock used by config/Sync, freshly recapture authority, authored/preset revision, original Swagger and snapshot, first plan, parent identities and absent targets. Compare to the original digest/observations; no automatic re-preview, approval refresh, or borrowed Sync receipt. Recheck exact target states at each exclusive create. Recheck authored/source/snapshot evidence before lock creation and verify resulting coherent lock, snapshot pins and artifacts before the terminal decision. Use the pre-lock authored revision for post-create verification, not equality to a composite revision that now legitimately includes the lock. A stale, busy, unsafe or occupied state refuses; do not silently clean it up.
- **Journal distinction.** Feasibility must prove a separate authenticated first-generation journal/receipt discriminator (not valid Sync v2 or config v1), reusing the checked engine, mutex and staging lifecycle. Accept an absent before-image for the final tracked lock **only** in this create-only kind. Validate kind, purpose, allowed entries and expected state on decoding and recovery too. Do not broaden Sync v2 `capture`, `decode`, plan hash, or receipt validation. If safe reuse needs an incompatible refactor or a new public writer entry, stop for maintainer review rather than relax an existing invariant.
- **Failure semantics.** Use existing Core same-filesystem staging, verified write order and commit publication, not a second CLI writer. Before the terminal decision, even a fully present lock is not a committed install. A normal refusal before staging leaves no generated files or lock advancement; a process interruption may leave a verified partial prefix and journal, never a successful result. Explicit recovery preview (`frontspan generate recovery-preview --cwd . --receipt-file <retained-file>`) returns discard/rollback/cleanup and a state digest. `recovery-apply` requires that original receipt and exact current state digest. Roll back only verified created identities; preserve divergent/equal-byte-but-different files and refuse ambiguous cuts, live or uncertain writers, missing receipt, or reappearing targets. Committed cleanup never rewrites committed artifacts; preserve the receipt until reconciliation, do not retry `committed-cleanup-required`. After a verified commit, undo via reviewed Git revert of the coherent app change and lock, preserving independently provisioned inputs according to the handoff. This is recoverable local POSIX I/O, not multi-file atomicity, hostile-filesystem safety, or power-loss certification.

## Preserve #86 and platform boundaries

Leave Sync v1 transition text and pin semantics and the existing v2 receipts/recovery unchanged. Retain all three known answers in [`workflow.test.mjs`](../../packages/codegen/test/sync/workflow.test.mjs), including breaking `sha256:92760cb24be0e40293da242eda2d8066c9ae078340050c06d304a9923dbac5bb`, compatible `sha256:d27e8d6d1b762547df3eae5ed553d1c380207dfd75d59890e5633baceebbf8a0`, and review-required `sha256:1be4b795c0024a055bd736d1ef58bed7f47bcff1ca63e89fcbc1a82cb5f73a8e`. Keep baseline-only check, actual ownership preflight, fixed roles/settings, independently trusted opt-in or prior exact approval plus Git governance, and fresh replay of both roles and authority under the original approved digest. Preserve split Codegen scheduling, replay isolation, writer exclusion both ways, negative controls and the five-second IPC barriers in the [transaction test oracle](../../packages/codegen/test/sync/transaction-oracle.mjs). A first-generation grant never authorizes Sync, migration, or a runtime request.

Positive raw import remains original Swagger 2.0 JSON/YAML on macOS with reviewed `sandbox-exec` and the pinned Node lines (24.22.3 and 26.13.1). Preserve the existing resolver ceilings (1 MiB/document, 8 MiB aggregate, 32 documents, depth 64, 100,000 nodes, 10,000 refs, 64 non-schema hops, 256 diagnostics), validator budget, 256 KiB lock/snapshot per file, 8 MiB snapshot set and Core I/O/journal limits. Lower the pilot to one document, never raise a limit. The oracle’s five seconds are not an importer/HTTP deadline. Do not add remote ingestion, OpenAPI 3.x, proxy/auth, query/runtime adapters, Studio/native, snapshot-format changes, or release support. Linux #57 and Windows #58 remain separate MVP prerequisites, not evidence gaps to paper over with mocked positive imports.

## Feasibility gates and handoff

- Validate the sample against stock config/effective policy and the real macOS importer after #106’s immutable handoff. Inspect an actual offline-installed CLI artifact, worker/schema permissions, tarball/license closure and no workspace/test dependence. Demonstrate one selected closure, unrelated operation exclusion, same bytes and lock in two clean roots, and an unchanged clean check. The initial preview cannot change the tree or create cache/journal. Run an external `next build` using the handwritten import; test negative cases without application endpoint access.
- Independently verify refusals for absent/wrong grant, unauthorized or changed raw bytes, invalid/unsupported selection, missing/mismatched snapshot, wrong root/profile, occupied target or lock, unsafe layout, stale approvals and concurrent changes. Verify first-action/Sync receipt separation, writer exclusion with config/Sync, rollback before and after lock creation before terminal publication, committed cleanup, and first-write repeat with no rewrites. Maintain the original #86 positive and negative suites and exact CI/head review. No test or feasibility execution is claimed by this draft.
- Hand off the reviewed application commit, producer artifact digest/install instructions, selected tuple, source/exposed/lock/artifact pins and dependency/limit evidence to [#108](https://github.com/1felek/frontspan/issues/108). The minimum #107 artifact contains only types and barrels. A callable binder and generated validators are **not** installed or authorized by it. #108 needs independently approved `DirectServiceAuthority` and target/runtime evidence, the existing `renderValidatedServiceGeneration` profile and packaged `@frontspan/http` plus `zod/v4` resolution. If adding that profile would change the accepted type-only lock, it needs a separately reviewed profile transition or an explicitly approved different initial candidate; do not rewrite the baseline as an incidental step. Do not demonstrate runtime execution using the example URLs or substitute a handwritten unvalidated fetch. See [ADR-019](../decisions/ADR-019-http-query-security-v1.md).

### Questions for independent review and maintainer decision

1. Can the already trusted producer process own a synthetic exact-input grant and can a reviewer independently deliver and verify the matching canonical snapshot without creating a provisioning product? Who owns that immutable evidence? If either is unavailable, does the issue stay blocked rather than introduce a new trust root?
2. Is a create-only Core admission with a separate recovery discriminator acceptable, and can it be composed privately with the installed CLI using the existing toolchain? Can the first-lock absence and pre/post-publication recovery invariants be proved without changing accepted Sync behavior?
3. Does the first-plan digest bind the local root, current evidence, exact output and absence strongly enough while keeping artifact/lock bytes portable? Do both the import and locked recapture consume the exact authorized bytes without substituting cached evidence?
4. Is types-and-barrels success sufficient for #107, and who owns the admission/profile-transition and packed-runtime decision needed for #108? Is a narrow approved initial validated profile preferable to a later transition if #108 cannot be delivered otherwise?
5. Which reviewed exact candidate, app handoff, packed tests and CI results will support the separate implementation/merge decision? No publication or automatic merge follows from this draft.
