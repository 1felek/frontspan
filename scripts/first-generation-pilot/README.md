# #107 private pilot candidate — not write authorization

This is an unpublished, local successor to the archived #113 pilot, for the synthetic `widgets.read` Swagger 2.0 GET and types/barrels only. The carrier keeps the packed importer and unmodified #105 public Core archive. It privately co-emits the types-only-compatible Core reader with the existing transaction and Codegen replay. Only the pilot copy of Sync’s workflow resolves its config and revision reads through that co-emitted Core. Its private read adapter rejects any authored view other than one `types-only` endpoint before requesting baseline custody; the existing tuple, replay, types profile, and toolchain checks still apply. The application consumes only generated TypeScript. There are no new package exports, CI changes, production contracts or changes to either checked-in Next fixture. Positive Swagger import requires the reviewed macOS sandbox. See the [Core handoff](../../docs/planning/S6-107-CORE-HANDOFF.md) and the [feasibility design](https://github.com/1felek/frontspan/blob/5fc1d939dbae4a773999ac12acb6923e087cde2b/docs/planning/S6-107-FIRST-GENERATION-DESIGN.md).

## Reproduce the candidate without custody

Build from the precise integration head on Node 26.13.1/pnpm 11.29.0. Use a new directory outside the repository for `RUN`, the retained #105 Core archive, and the original producer lane registry archives. The pilot adds the workspace-lock-pinned TypeScript 6.0.3 registry archive (used by the existing Sync baseline-check module graph, not granted to the Swagger worker). `fetch` is optional if all archives are already present; it is the only step below that may need network access. The packer's digest is an author observation, not an independent pin; the witness must obtain the expected digest out of band, then run the external byte verifier **before loading any candidate module**.

```sh
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm build --force
python3 scripts/installed-producer/package.py fetch --pilot "$RUN/deps"
python3 scripts/installed-producer/package.py pack --pilot "$RUN/deps" "$RUN"
python3 scripts/first-generation-pilot/stage.py "$RUN"
```

In `$RUN/consumer/package.json`, use `private: true` and these dependencies:

```json
{
  "@frontspan/core": "file:../frontspan-core-0.0.0.tgz",
  "@frontspan/first-generation-producer": "file:../frontspan-first-generation-pilot-0.0.0.tgz"
}
```

Install and verify on application Node 24.22.3/npm 11.19.1. Repeat in a fresh run directory and installation on Node 26.13.1/npm 11.20.0 for the second pin. Use a physical absolute path for `RUN`. Disable npm bin-link creation so the verifier can reject **all** links inside the carrier; use its installed executable directly. Never install the standalone carrier and the pilot variant together: they deliberately use the same private npm name and reviewed worker layout.

```sh
npm --prefix "$RUN/consumer" install --offline --ignore-scripts --bin-links=false \
  --engine-strict --no-audit --no-fund --cache "$RUN/npm-cache"
python3 scripts/installed-producer/package.py verify --pilot "$RUN/deps" \
  "$RUN/frontspan-first-generation-pilot-0.0.0.tgz" "$RUN/frontspan-core-0.0.0.tgz" \
  --producer-sha256 "$EXPECTED_PILOT_SHA256" --consumer "$RUN/consumer"
cp scripts/installed-producer/probe.mjs "$RUN/consumer/worker-probe.mjs"
cp scripts/first-generation-pilot/probe.mjs "$RUN/consumer/pilot-probe.mjs"
node "$RUN/consumer/worker-probe.mjs"
node "$RUN/consumer/pilot-probe.mjs" "$RUN" > "$RUN/proposal.json"
"$RUN/consumer/node_modules/@frontspan/first-generation-producer/dist/pilot-cli.mjs" \
  generate --cwd "$RUN/app-a" --endpoint widgets.read --unsigned-proposal
```

`stage.py` copies the tracked Next app, preserves the design’s exact root and Swagger bytes, and stages the two authored documents below. The endpoint has no HTTP destination, eligibility, proxy route, query helper or authored runtime policy. The local importer still requires original Swagger 2.0 and the existing bounded worker; this mode does not support URL imports.

```json
{
  "schemaVersion": 1,
  "id": "widgets",
  "kind": "http",
  "contract": {
    "kind": "file",
    "path": "frontspan/contracts/widgets.swagger.json"
  }
}
```

```json
{
  "schemaVersion": 1,
  "id": "widgets.read",
  "resourceId": "widgets",
  "source": { "method": "GET", "path": "/widgets/{id}" },
  "domain": "widgets",
  "name": "readWidget",
  "execution": { "mode": "types-only" },
  "response": { "kind": "data" },
  "query": { "kind": "none" }
}
```

The stock archived reader refuses these documents (missing `/upstream`; with a legacy resource, unsupported `/execution/mode`). To verify offline, build Core from archived `5207432c2703c0ed37efe030dd05350def727b7e`, stage its direct fixture with its original `stage.py`, and stage the successor fixture with this script. Run `node scripts/first-generation-pilot/verify-config-compat.mjs <archived-core-dist/load-config.js> <archived-stage/app-a> <successor-stage/app-a>` from this built workspace. The packed pilot probe also tests #105 refusal and the successor’s effective types-only configuration, and verifies that installed `--check` reaches a baseline callback that explicitly refuses. An otherwise valid `direct` config with the same endpoint tuple is refused before invoking that callback. No `clean` outcome is tested or claimed. Do not substitute the direct fixture or reuse its pins or authorization.

The installed `--unsigned-proposal` mode accepts only the exact staged synthetic authored files (bound by Core’s authored revision) and exact original Swagger bytes (pinned inside the bounded importer capture before decode/worker dispatch). It replays a canonical snapshot in memory and reports `status: "unsigned-proposal"`, `authorized: false`, and snapshot/artifact digests. It does not read or produce custody, issue a plan/approval digest, or write a snapshot, lock, receipt, or generated file. It cannot be combined with apply or check. Normal preview, apply and check still refuse without their respective authority.

The probe verifies the installed summary across two roots against pinned in-memory replay, checks target absence and before/after tree equality, and reports unsigned pins and refusals. The three proposed artifacts are also copied to sibling `rendered-evidence/` for compile-only verification. To repeat the Next proof, copy `fixtures/projects/existing-next/` to a **third** root beside that evidence. There, add a handwritten `app/widget-input.ts` importing `ReadWidgetInput` from `../../rendered-evidence/src/generated/widgets/index.js` and returning `{ path: { id } }`. Use it for the inventory row key in `app/page.tsx`. Run the existing locked `npm ci --offline --ignore-scripts --engine-strict --strict-peer-deps --no-audit --no-fund`, `npm run typecheck`, and `NEXT_TELEMETRY_DISABLED=1 npm run build` with the previously populated cache. This only proves consumption of proposal bytes, not Core apply or adoption of an accepted baseline.

## Current Core compatibility boundaries

- **Presets:** The pilot uses empty preset evidence and selects no environment profile. Outside that fixed pilot, Core still requires verified evidence for authored pins. Without any explicit preset mode list, the effective allowed modes are `direct` and `proxy`, with `types-only` included only if an authored endpoint uses it. Explicit `allowedExecutionModes` lists intersect; each such list must include `types-only` for that mode to pass, and an empty intersection fails. `deniedMethods` still applies to all endpoints, including types-only. Timeout/retry caps still take the strictest values, `requireStrictValidation` still accumulates and requires the validation module, and inherited policies remain subject to these constraints. Public environment name allowlists still intersect. Root `defaults.execution` remains a `direct`/`proxy` editor hint, not a mode selector.
- **Mixed configs and profiles:** Core can load runtime and types-only endpoints in one project on separate resources. A profile can still override upstream and defaults on an upstream-backed resource and policies on runtime endpoints, subject to existing validation and preset policy. It cannot add `upstream` or `defaults` to a destination-free resource or `policies` to a types-only endpoint, even in an unselected profile. This is Core config behavior, not support for mixed/profiled generation or baseline checks in the single-endpoint pilot.
- **Offline resources:** `ResourceConfig` still requires `upstream`. Loaded documents use `AuthoredResourceConfig`, the union of `ResourceConfig` and the destination-free `OfflineResourceConfig`, so TypeScript callers must narrow before reading `upstream`. Effective `upstreamBaseUrl` (including its provenance entry) is optional. Existing valid direct/proxy documents keep their shape and still require upstream in Core config validation; missing upstream is allowed only on a local file-contract resource without `direct` or resource defaults. A types-only endpoint requires such a resource and cannot declare runtime policy, a proxy route, or query helpers. The separate #105 archive still has the older schema and typings.

## Local integration evidence

**Historical evidence.** The digests and results below were recorded for earlier carriers that bundled the previous Hyperjump validator. They do not describe archives built from this source, and those archives are not cleared for redistribution. Obtain the expected digests for the current candidate from its reviewed #107 delivery record.

On macOS 27.2.1 arm64, the Node 26.13.1/pnpm 11.29.0 offline build and deterministic repack produced pilot SHA-256 `f9a7de3b7c5e87df5a85578e1acc8341463bf9eee52de3f6a0c6f4d56e4b47ff` and used unchanged #105 Core SHA-256 `5a1de2ac6bba12f55dd004ae5c5013fb6cb4a7765d7fae0eaba3d1d7ca2aab75`. The commands above passed with retained dependency archives (no `fetch`), on fresh offline npm installs on both Node pins, using the locally observed pilot hash for byte comparison, **not** independent custody. The worker probes verified five denied reads, Node and OS write denial, and OS loopback-bind denial. Both installs returned the same unsigned snapshot digest `sha256:2ae468de0203da76966f441185c76ed3b0466e06780847b0cc7ccac77e1209ef` and the same three types/barrel hashes across two roots each. No Next build, authorized write, accepted baseline, independent head review, or hosted CI was exercised in this run.

Node 26 workspace checks: `pnpm lint`, `pnpm format:check`, `pnpm typecheck --force`, `pnpm build --force`, `pnpm test --force`, and `git diff --check`. From `packages/core`, `pnpm exec vitest run test/load-config.test.mjs test/effective-policy.test.mjs` passed 66 tests.

## Handoff to distinct non-author witnesses

Do not start a write from the probe or from a shell invocation of the bare pilot executable. It has no authority provider. This repository does not issue, authenticate, distribute or store grants or verify witness identities; no launcher script or data record in the checkout can substitute for a reviewed external custody mechanism.

1. **Scope/artifact custodian and eligibility witness, before any plan approval:** Independently rebuild and verify the exact integration head, installed dependency inventories, #106 tree, synthetic authored files and effective base config/policy, selected `['widgets','GET','/widgets/{id}']`, exact original Swagger bytes, independently reviewed canonical snapshot bytes, and types-only toolchain. Establish the authenticated maintainer decision covering that evidence. On exactly one canonical root, independently attest checkout binding, base config revision, empty targets and idle writer state, and establish fresh unspent eligibility in separate custody. `proposal.json` is only a comparison aid. Re-materializing or moving the root requires fresh evidence. Do not run Next or npm in the prospective write root before the write; keep the verified producer installation outside that root.
2. **Trusted launcher under the custodian's control:** After verifying exact archive and installation bytes, it may bind the installed internal `dist/pilot-cli.mjs` `runPilot(argv, custody)` to authenticated in-process callbacks. This relative file entry is for the controlled launcher only, not a package export or application API. `custody.verifyAuthority(request)` must verify **scope and fresh checkout eligibility** on `preview`, `prepare` and `apply`, return the immutable Core grant fields from the Core handoff, or refuse. Bind the supplied `projectBinding`, root, exact authorized revision and selection; on `apply`, durably and exclusively claim the original attempt under Core's lock, using the genuine prior approval and external spent ledger. No env, argv, checkout data, matching bytes or receipt may stand in for that verification. Do not provide this callback until the evidence chain and its verifier are reviewed. A digest matching the proposal is not eligibility.
3. **Original local intent and receipt:** Pass `generate --cwd <canonical-root> --endpoint widgets.read` through the trusted launcher first. Confirm preview has no tree changes and save its exact Core `planDigest`. Only after explicit operator approval of that original digest on that same root may the launcher accept `--apply --approve <original-digest> --receipt-file <unused-absolute-path>`. `custody.receiptDirectory` must be an owner-only physical directory outside the checkout, with stable ancestry and trusted local POSIX storage; the file must be its direct child. Preparation is read-only; the launcher retains and syncs a separate exclusive `0600` receipt before Core gets the in-process original. A committed-cleanup-required result is **not** permission to try again. Keep the receipt private and use the Core handoff's exact-state recovery process if required.
4. **Different baseline-only witness, after verified commit:** Independently review the exact applied lock, snapshot, settings, artifacts and checkout then supply `custody.captureBaseline({ root, endpointId })` with accepted `{ lockBytes, snapshots, settings }` in the existing baseline-only replay shape. Run `generate … --check` through the launcher with baseline custody only. It requires authored `execution.mode: "types-only"` and requires both current authored selection and verified replay to contain exactly `widgets.read` for the tuple `["widgets", "GET", "/widgets/{id}"]`, and checks idle writer state both sides of baseline replay and does not request an importer, candidate or first-generation authority. Until that separately authenticated capture exists, do not treat success from apply or matching bytes as `clean`. Do not hand off to #108 without the issue's remaining independent review and CI gates.
