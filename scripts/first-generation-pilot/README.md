# #107 private pilot candidate — not write authorization

This is an unpublished, local pilot for the synthetic `widgets.read` Swagger 2.0 GET and types/barrels only. The archived installed composition uses the packed importer from `ad9ad5a`, the unmodified #105 public Core archive, and a private co-emission of the `07b22f5` Core transaction and Codegen snapshot replay. The application consumes only generated TypeScript. There are no new package exports, CI changes, production contracts or changes to either checked-in Next fixture. Positive Swagger import requires the reviewed macOS sandbox. See the [Core handoff](../../docs/planning/S6-107-CORE-HANDOFF.md) and the [feasibility design](https://github.com/1felek/frontspan/blob/5fc1d939dbae4a773999ac12acb6923e087cde2b/docs/planning/S6-107-FIRST-GENERATION-DESIGN.md).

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

Install and verify on application Node 24.22.3/npm 11.19.1. Disable npm bin-link creation so the verifier can reject **all** links inside the carrier; use its installed executable directly. Never install the standalone carrier and the pilot variant together: they deliberately use the same private npm name and reviewed worker layout.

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

The stock archived reader refuses these documents (missing `/upstream`; with a legacy resource, unsupported `/execution/mode`). To verify offline, build Core from archived `5207432c2703c0ed37efe030dd05350def727b7e`, stage its direct fixture with its original `stage.py`, and stage the successor fixture with this script. Run `node scripts/first-generation-pilot/verify-config-compat.mjs <archived-core-dist/load-config.js> <archived-stage/app-a> <successor-stage/app-a>` from this built workspace. The existing installed `--check` composition still uses the public Core reader, so it requires a compatible reader before it can check this configuration. Do not substitute the direct fixture or reuse its pins or authorization.

The probe manually places an **unsigned** canonical snapshot in each fresh fixture, runs pinned replay, checks target absence and before/after tree equality, and reports unsigned pins and refusal results. The lock is never written. The three proposed artifacts are also copied to sibling `rendered-evidence/` for compile-only verification. To repeat the Next proof, copy `fixtures/projects/existing-next/` to a **third** root beside that evidence. There, add a handwritten `app/widget-input.ts` importing `ReadWidgetInput` from `../../rendered-evidence/src/generated/widgets/index.js` and returning `{ path: { id } }`. Use it for the inventory row key in `app/page.tsx`. Run the existing locked `npm ci --offline --ignore-scripts --engine-strict --strict-peer-deps --no-audit --no-fund`, `npm run typecheck`, and `NEXT_TELEMETRY_DISABLED=1 npm run build` with the previously populated cache. This only proves consumption of proposal bytes, not Core apply or adoption of an accepted baseline.

## Handoff to distinct non-author witnesses

Do not start a write from the probe or from a shell invocation of the bare pilot executable. It has no authority provider. This repository does not issue, authenticate, distribute or store grants or verify witness identities; no launcher script or data record in the checkout can substitute for a reviewed external custody mechanism.

1. **Scope/artifact custodian and eligibility witness, before any plan approval:** Independently rebuild and verify the exact integration head, installed dependency inventories, #106 tree, synthetic authored files and effective base config/policy, selected `['widgets','GET','/widgets/{id}']`, exact original Swagger bytes, independently reviewed canonical snapshot bytes, and types-only toolchain. Establish the authenticated maintainer decision covering that evidence. On exactly one canonical root, independently attest checkout binding, base config revision, empty targets and idle writer state, and establish fresh unspent eligibility in separate custody. `proposal.json` is only a comparison aid. Re-materializing or moving the root requires fresh evidence. Do not run Next or npm in the prospective write root before the write; keep the verified producer installation outside that root.
2. **Trusted launcher under the custodian's control:** After verifying exact archive and installation bytes, it may bind the installed internal `dist/pilot-cli.mjs` `runPilot(argv, custody)` to authenticated in-process callbacks. This relative file entry is for the controlled launcher only, not a package export or application API. `custody.verifyAuthority(request)` must verify **scope and fresh checkout eligibility** on `preview`, `prepare` and `apply`, return the immutable Core grant fields from the Core handoff, or refuse. Bind the supplied `projectBinding`, root, exact authorized revision and selection; on `apply`, durably and exclusively claim the original attempt under Core's lock, using the genuine prior approval and external spent ledger. No env, argv, checkout data, matching bytes or receipt may stand in for that verification. Do not provide this callback until the evidence chain and its verifier are reviewed. A digest matching the proposal is not eligibility.
3. **Original local intent and receipt:** Pass `generate --cwd <canonical-root> --endpoint widgets.read` through the trusted launcher first. Confirm preview has no tree changes and save its exact Core `planDigest`. Only after explicit operator approval of that original digest on that same root may the launcher accept `--apply --approve <original-digest> --receipt-file <unused-absolute-path>`. `custody.receiptDirectory` must be an owner-only physical directory outside the checkout, with stable ancestry and trusted local POSIX storage; the file must be its direct child. Preparation is read-only; the launcher retains and syncs a separate exclusive `0600` receipt before Core gets the in-process original. A committed-cleanup-required result is **not** permission to try again. Keep the receipt private and use the Core handoff's exact-state recovery process if required.
4. **Different baseline-only witness, after verified commit:** Independently review the exact applied lock, snapshot, settings, artifacts and checkout then supply `custody.captureBaseline({ root, endpointId })` with accepted `{ lockBytes, snapshots, settings }` in the existing baseline-only replay shape. Run `generate … --check` through the launcher with baseline custody only. It requires both current authored selection and verified replay to contain exactly `widgets.read` for the tuple `["widgets", "GET", "/widgets/{id}"]`, and checks idle writer state both sides of baseline replay and does not request an importer, candidate or first-generation authority. Until that separately authenticated capture exists, do not treat success from apply or matching bytes as `clean`. Do not hand off to #108 without the issue's remaining independent review and CI gates.
