# Sprint 6 adoption guide — PARTIAL

For [#109](https://github.com/1felek/frontspan/issues/109). The [approved reduced Sprint 6 scope](https://github.com/1felek/frontspan/issues/104#issuecomment-7831614134) is private macOS standalone types-only adoption in an existing Next.js app. This guide distinguishes landed package and app adoption, the independently replayed but unmerged types-only candidate, and landed offline HTTP preparation. It is not a public contract, a release, or an end-to-end runtime pilot.

## Follow the pinned recipes

1. **Packages — landed #105.** Follow the [package verification and handoff at `71ef6fdb9e899876e5824f7fce588d3c2e8b57db`](https://github.com/1felek/frontspan/blob/71ef6fdb9e899876e5824f7fce588d3c2e8b57db/docs/testing/SPRINT-06-PACKAGES.md) for producer commands, hashes and the offline package smoke. The [#105 completion record](https://github.com/1felek/frontspan/issues/105) reports matching hashes and four fresh npm/pnpm installs across both Node pins after landing. Use the verified Core, CLI and Commander archives; the smoke is not the Next.js install recipe.
2. **Baseline — no Frontspan.** Use the [standalone control at `34397d67d31e6b80d5ddbc5fa971461f5a7b6b20`](https://github.com/1felek/frontspan/blob/34397d67d31e6b80d5ddbc5fa971461f5a7b6b20/fixtures/projects/existing-next/README.md) to verify the existing app in a clean external directory. Establish the production behavior before adoption, not just a passing build.
3. **Adoption — #106, landed in [#112](https://github.com/1felek/frontspan/pull/112).** In a checkout of [the integration recipe at `060da84fc28f5aa9d728744d27f6ead7d9a13cc6`](https://github.com/1felek/frontspan/blob/060da84fc28f5aa9d728744d27f6ead7d9a13cc6/fixtures/projects/existing-next-integration/README.md), follow the fixture instructions from archive verification through the post-adoption production run. The landed recipe records macOS arm64 verification with Node `24.22.3` and npm `11.19.1` for the app. Before and after adoption, typecheck and production build passed; the page and stylesheet returned `200`, the page retained all three items and the 2-of-3 reorder summary, and an unknown route returned `404`. The installed CLI reported `0.0.0`; `doctor` and `validate` both exited `0`. No application runtime operation was exercised.

## Manual work and observed friction

- **Stage and verify artifacts.** The archives are not in Git. Obtain the retained set or rebuild using the pinned producer and a populated pnpm store; an empty store cannot bootstrap offline. Commander is a repack, not interchangeable with a registry tarball. Keep the artifacts beside the external app as the recipe shows, and stop on any checksum mismatch. The initial locked install may contact npm for the existing app dependencies; the Frontspan adoption install uses offline mode with lifecycle scripts disabled.
- **Reconcile exact pins and tarball resolutions.** The fixture first has npm record tarball integrity, then changes the three development declarations to exact versions and lets npm reconcile the lock before a fresh locked install. `doctor` does not accept temporary `file:` declarations as exact pins. Keep Commander as the direct development pin used to resolve the CLI dependency, and retain the sibling archives referenced by the lock. Do not hand-edit the lock or use scaffold commands as installers.
- **Add config and check the actual install.** Copy the minimal v1 `frontspan.config.json` and run the installed binary against the canonical app root. The only lasting input changes in the external app were the config, three development pins, and corresponding npm lock records. Existing sources, scripts, dependency pins and baseline lock entries were preserved. `doctor` is not a substitute for checking the installed tree or rebuilding and serving the app.
- **Count only the adoption block.** [The #109 count](https://github.com/1felek/frontspan/issues/109#issuecomment-7784865647) is nine top-level commands: four npm pin/install/reconciliation commands, one config copy, three installed CLI calls, and one verifier. The verifier itself makes seven CLI calls (two positive, five refusal). Baseline setup, package production, and Next.js verification are separate. This is not a timing result.

### Recorded refusal checks

Use the linked fixture verifier in a disposable copy. These controls returned exit `2`; recover by restoring the valid input and rerunning the positive checks, not by weakening validation.

| Control                                   | Diagnostic and recovery                                                                                                                                         |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Select `app/` instead of the project root | `MANIFEST_MISSING` from `doctor`, `CFG_MISSING_ROOT` from `validate`. Select the canonical app root.                                                            |
| Add a second manager lock marker          | `MANAGER_AMBIGUOUS` from `doctor`. Remove the test marker and keep the authoritative npm lockfile.                                                              |
| Use a non-string project name             | `CFG_SCHEMA_INVALID` from `validate`. Restore the valid config.                                                                                                 |
| Pin a preset without evidence             | `CFG_PRESET_EVIDENCE` from `validate`. Keep this fixture unpinned; a project that needs a preset must obtain independently approved evidence, not fabricate it. |

## #107 project-local npm — independent types-only replay

**Pending landmark — [#113](https://github.com/1felek/frontspan/pull/113) has not landed.** The pre-merge licensing check found a blocker. The [standalone runbook at `118b513fc4d601ded27bce73749f3e2a48ed4de5`](https://github.com/1felek/frontspan/blob/118b513fc4d601ded27bce73749f3e2a48ed4de5/scripts/first-generation-local/README.md) (tree `146b52db049a414e844ad80c7d2815342fbbf029`) and the hashes below identify the exact functionality replayed, not licensing clearance or distribution approval. Do not substitute another head or call this landed. Reconcile the guide with the exact artifact and landed commit after licensing is resolved and the new candidate is verified and approved.

### Prepare the private app and its inputs

Use only already authorized artifacts: `frontspan-cli-local-0.0.0.tgz` (SHA-256 `5393014a944815ce237cf5093079007706390577b988f8c730d3c2773817c868`) and the unchanged #105 `frontspan-core-0.0.0.tgz` (SHA-256 `5a1de2ac6bba12f55dd004ae5c5013fb6cb4a7765d7fae0eaba3d1d7ca2aab75`). Do not substitute the stock #105 CLI or the organizational pilot. Use a non-elevated account on reviewed macOS with the `sandbox-exec` worker. Use the pinned runbook to set `REPO` (physical exact-source checkout), `DEPS` (absolute directory of pinned registry archives), `RUN` (private physical run directory outside the workspace), and `EXPECTED_SHA256` (the CLI digest above). With Node `26.13.1` and pnpm `11.29.0`, run `pnpm install --offline --frozen-lockfile --ignore-scripts` and `pnpm build --force` in `REPO` even if the archives are prepacked; without first-party build outputs the verifier reported `Missing build: openapi/internal`. Copy the two archives into `RUN` without repacking, define `verify_frontspan` as in the runbook, and stop on any checksum or verifier mismatch.

Run `python3 "$REPO/scripts/first-generation-local/stage.py" "$RUN" app` to create a new synthetic app at `"$RUN/app"`, not to overlay an existing app. For your own clean disposable checkout, author the equivalent three config files:

| File                                                                                                                                                                                                      | Required input in this recipe                                                                                                                                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`frontspan.config.json`](https://github.com/1felek/frontspan/blob/118b513fc4d601ded27bce73749f3e2a48ed4de5/scripts/first-generation-local/fixture/frontspan.config.json)                                 | `schemaVersion: 1`, project name, `modules.codegen: true`; no presets or selected profile.                                                                                                                                               |
| [`frontspan/resources/widgets.json`](https://github.com/1felek/frontspan/blob/118b513fc4d601ded27bce73749f3e2a48ed4de5/scripts/first-generation-local/fixture/frontspan/resources/widgets.json)           | Resource `widgets`, `kind: "http"`, local `contract.kind: "file"`; omit `upstream` and runtime defaults.                                                                                                                                 |
| [`frontspan/endpoints/widgets/read.json`](https://github.com/1felek/frontspan/blob/118b513fc4d601ded27bce73749f3e2a48ed4de5/scripts/first-generation-local/fixture/frontspan/endpoints/widgets/read.json) | Select `widgets.read` on `widgets`: `GET /widgets/{id}`, domain `widgets`, name `readWidget`, `execution.mode: "types-only"`, data response, no query helper. This selects an operation for generation; it does not authorize a request. |

Use the [synthetic original Swagger 2.0 fixture](https://github.com/1felek/frontspan/blob/118b513fc4d601ded27bce73749f3e2a48ed4de5/scripts/first-generation-local/fixture/frontspan/contracts/widgets.swagger.json), or a local original Swagger 2.0 JSON/YAML file you are authorized to import and store, under `frontspan/contracts/`. Use the self-contained projection supported by this recipe; no remote inputs, OpenAPI 3.x, or conversion fallback. Keep the checkout and its input, snapshot and output parents ordinary, owned and free of symlinks. Start with empty `src/generated/` and `src/generated/widgets/` parents and no baseline `frontspan/frontspan.lock.json`. Keep handwritten code outside generated ownership.

### Install and validate from the physical app root

With Node `24.22.3`, npm `11.19.1` and a populated npm cache, use the project's own npm install. The commands below assume the app and both archives are siblings in `RUN` and that `verify_frontspan` is defined as above.

```sh
cd "$RUN/app"
PROJECT=$(pwd -P)
npm install --offline --ignore-scripts --engine-strict --strict-peer-deps --no-audit --no-fund \
  --save-dev --save-exact ../frontspan-cli-local-0.0.0.tgz ../frontspan-core-0.0.0.tgz
npm ci --offline --ignore-scripts --engine-strict --strict-peer-deps --no-audit --no-fund
verify_frontspan --consumer "$PROJECT"
./node_modules/.bin/frontspan validate
```

Stop on failure. Review the manifest and npm lock diff; keep both archives at the same relative paths. No override, separate tools install or pnpm install in the app is needed. Use the direct bin, not plain `pnpm exec`, which can refuse the manager mismatch; bypassing only the manager check can trigger an implicit install. The stock #106 `doctor` result does not cover this variant: `doctor` expects exact version pins, not these `file:` pins, and does not attest installed bytes, generation readiness or runtime admission. Do not change the pins to silence it; use installed-byte verification and `validate`.

### Export, stage, preview and apply

Export to a private scratch file outside the app. Redirect only stdout so the CLI's expected destination remains visible on stderr.

```sh
SNAPSHOT_TMP=$(mktemp "$RUN/widgets-snapshot.XXXXXXXX")
./node_modules/.bin/frontspan generate --endpoint widgets.read --snapshot > "$SNAPSHOT_TMP"
```

Review the exact bytes before staging: snapshots can include unselected operations and must not be shared or committed without authorization. Export does not stage a snapshot. Pass the resource ID `widgets`, not the endpoint ID `widgets.read`, to the staging helper.

```sh
python3 "$REPO/scripts/first-generation-local/stage_snapshot.py" "$PROJECT" widgets "$SNAPSHOT_TMP"
```

Match the helper's result to the CLI's stderr destination (`frontspan/contracts/.snapshots/widgets/<sha256>.json`). The helper derives the digest filename, refuses links in staging parents, and creates the snapshot exclusively; it does not replace an occupied path or authorize apply. Preview is read-only:

```sh
./node_modules/.bin/frontspan generate --endpoint widgets.read
```

Review the preview, then run apply on a real terminal (PTY):

```sh
./node_modules/.bin/frontspan generate --endpoint widgets.read --apply
```

Compare the displayed plan digest with the reviewed preview and type `yes` only if they match. Stop if they differ; do not pipe consent. There is no `--yes`, digest-entry or noninteractive mode. Apply revalidates the exact plan under the writer lock. Core creates `src/generated/widgets/types.ts`, `src/generated/widgets/index.ts` and `src/generated/index.ts`, with `frontspan/frontspan.lock.json` written last. It does not edit authored files, adopt occupied output, or update an existing baseline. The private ignored writer directory scaffold may remain. Do not remove a lock or generated files to force a retry.

If apply succeeds, run the local check. Add `app/widget-input.ts` and edit `app/page.tsx` as in the pinned runbook to consume `ReadWidgetInput` via an `import type` from the generated domain barrel. Build with the app's unchanged scripts and check again:

```sh
./node_modules/.bin/frontspan generate --endpoint widgets.read --check
# Add the handwritten type usage before running the build checks.
export NEXT_TELEMETRY_DISABLED=1
npm run typecheck
npm run build
./node_modules/.bin/frontspan generate --endpoint widgets.read --check
```

`clean` means the pinned local inputs, lock and generated bytes agree. It is not organizational approval, protected-base enforcement, or proof of runtime behavior.

### Recover only a verified attempt

On pending recovery or cleanup, do not retry apply. From the same physical app root on a terminal, run `./node_modules/.bin/frontspan generate --endpoint widgets.read --recover`. Review the exact discard, rollback or cleanup offered by Core and consent only if it matches the expected state. Keep the private receipt and claim under `~/.frontspan-first-generation-v1` outside Git; they are recovery custody, not permission to apply. If the journal is missing or ambiguous, the target diverged, custody is unverified, or cleanup still fails, leave the checkout and custody intact for inspection. `TX_BUSY` or a missing lock alone does not prove safe abort. If the CLI explicitly reports that it cleared its own refused attempt, let any competing writer finish and review a fresh plan before retrying. This coordinates cooperative writers; it is not multi-file atomicity or a power-loss guarantee.

### Independent clean-room result — types only

On macOS 27.2.1 arm64, the non-author replay verified the prepacked archives and installed bytes without repacking or using a pipeline harness. The manifest gained only two `file:` dev pins; all 72 pre-existing non-root npm lock records were unchanged, and 18 new records covered the two packages and 16 bundled dependency instances. Preview and interactive apply showed the same plan (`sha256:7df23b8ed0582d09411c5d4e3a6ca944627a2e07cf79786ed2cfdc8601ebc6a1`). Both local checks were clean, and Next.js `16.5.1` typecheck and production build passed. The build statically prerendered `/`; no server was started and no HTTP target was looked up or called. No services, runtime code, or validators were generated.

| Replay output                             | SHA-256                                                            |
| ----------------------------------------- | ------------------------------------------------------------------ |
| npm lock after install and build          | `389eb33610bc3418e65b0218959830562b12fab7935f928a9da9e04bfad4128c` |
| Staged `widgets` snapshot                 | `2ae468de0203da76966f441185c76ed3b0466e06780847b0cc7ccac77e1209ef` |
| Generated `frontspan/frontspan.lock.json` | `f8db4bc0557afade7396b423ed8d985c12ef0da9d7aa2d219b4a58a3e94b8072` |

- **102.157 seconds wall clock:** from just after private scratch allocation, before exact-source export, through the successful post-build check. Includes the initial failed no-build verification, bootstrap, orchestration, reviews and edits. Excludes preflight, initial allocation and after-run evidence inventory and write-up.
- **13 top-level consumer commands:** 3 install/verification (`npm install`, `npm ci`, installed-byte verifier), 7 validation/generation (`validate`, snapshot `mktemp`, export, stage helper, preview, apply, first check), and 3 app/post-check (typecheck, build, final check). Count each invocation once, not its subprocesses, wrapper definitions, environment setup, or evidence capture.
- **11 separate setup/verification commands:** run-directory `mktemp`, source `mkdir`, `git archive`, `tar` extract, one copy of both archives, checksum, initial failed verifier, workspace install, forced build, successful archive verifier, and `stage.py`.
- **8 separate manual actions:** review the manifest/lock diff, review the exported snapshot bytes, compare the reported and staged paths, review preview, compare the live plan, consent at the terminal, add `app/widget-input.ts`, and edit `app/page.tsx`.

This is partial #109 evidence on one app Node pin, not an active-effort or productivity measurement. The replay did not exercise recovery or implement an equivalent manual integration.

### Historical two-directory and recovery evidence — not the npm recipe

The [earlier runbook at `4dd4f61c22b886cd0eb1dcbdebdda45c3a4a44c3`](https://github.com/1felek/frontspan/blob/4dd4f61c22b886cd0eb1dcbdebdda45c3a4a44c3/scripts/first-generation-local/README.md) used a separate pnpm tools install and npm app. Its independently rebuilt standalone archive matched SHA-256 `3925491bc0d4daa2ed390bad1c5b9b5478fb96c4de9e9229f3ee56881631e8dc`.

- **Author-local:** The pinned runbook records the installed `pipeline.py --next` checks after the P1 fixes on macOS 27.2.1 arm64 with Node `24.22.3` and `26.13.1`, pnpm `11.29.0`, and Next.js `16.5.1`. The author also tested a real competing Core transaction and verified that its lock bytes and inode were unchanged. These are not hosted CI results.
- **Earlier independent external replay:** The retained external evidence includes the installed-byte verification, CLI transcript and successful `pipeline.py --next` log on Node `24.22.3`. The installed CLI previewed and applied the exact plan with terminal consent, then `generate --check` reported local consistency. Two app roots produced identical generated TypeScript and lock bytes (lock `sha256:f8db4bc0557afade7396b423ed8d985c12ef0da9d7aa2d219b4a58a3e94b8072`). The disposable app used the generated `ReadWidgetInput` and passed Next.js typecheck and production build.
- **Recovery and competition rechecked:** An interrupted apply was recovered by discarding the staged attempt, followed by a successful reapply and local check. The installed competition control returned `TX_BUSY`, cleared only the refused attempt’s private custody, and left the competing writer lock intact. This evidence covers those paths; it is not a clean review verdict, organizational baseline acceptance, a runtime handoff to #108, or the final #109 clean-room exercise.

## Private compatibility and public release gates

The [pinned Configuration v1 notes](https://github.com/1felek/frontspan/blob/118b513fc4d601ded27bce73749f3e2a48ed4de5/docs/specifications/CONFIGURATION-V1.md#compatibility-and-versioning) apply only to this private candidate. Runtime `ResourceConfig` still requires `upstream`; authored loaders now return `AuthoredResourceConfig` (including `OfflineResourceConfig`), so narrow before dereferencing `upstream` or passing the value to runtime code. Handle `types-only` explicitly in exhaustive execution-mode switches. Old v1 readers reject the new documents; the unchanged `schemaVersion: 1` does not imply compatibility. Do not introduce schema v2 or change package versions now.

Before any supported public release, resolve applicable first- and third-party license/notice obligations for the exact packed bytes. Treat the widened loader and execution-mode unions as breaking TypeScript API changes (major for a stable package); approve the public package/version strategy and either an explicit reader compatibility policy or, if the version must distinguish the full document language, a new schema version with a documented migration. Verify the supported host and consumer matrix, package inventory and provenance and obtain separate release approval under [ADR-015](../decisions/ADR-015-toolchain-compatibility.md). This is private macOS evidence only; [Linux #57](https://github.com/1felek/frontspan/issues/57) and [Windows #58](https://github.com/1felek/frontspan/issues/58) remain general MVP prerequisites.

## Runtime-enabled clean-room is separately deferred

- **#108 offline preparation — landed in [#114](https://github.com/1felek/frontspan/pull/114).** The [HTTP evidence at `da3ed5415e6e58a1413f09b5710ad96bfdc9280e`](https://github.com/1felek/frontspan/blob/da3ed5415e6e58a1413f09b5710ad96bfdc9280e/docs/testing/SPRINT-06-HTTP-PREP.md) records the private HTTP license fix, eight offline external package installs across the two Node pins, and earlier injected-Fetch controls. [#108](https://github.com/1felek/frontspan/issues/108) still needs the reviewed runtime handoff and independent admission. No target or browser origin was authorized and no production validated GET, malformed-response, cancellation, or normalized-error behavior was demonstrated in the app. The #106 inventory page is local data; the #107 build verifies types, not an API call.
- **Runtime-enabled independent clean-room ([#109](https://github.com/1felek/frontspan/issues/109)): deferred, not satisfied by the accepted private types-only replay.** After the reviewed types-to-runtime ownership handoff and #108 admission, a non-author must start from a clean external app and use only the finalized guide and approved, pinned artifacts. Build and run the production app, verify the admitted validated GET and failure controls, and record undocumented steps and blockers rather than using author assistance. Rerun affected steps after fixes. The runtime-enabled exit in [#110](https://github.com/1felek/frontspan/issues/110) remains gated.

## Runtime measurement plan — no comparison yet

Use the [pilot measurement protocol](PILOT-MEASUREMENT.md) separately. The untouched app is a starting point, not a manual implementation of the GET. Once the endpoint is available, compare both approaches from the same baseline using the same approved endpoint, acceptance checks and assistance rules. Log commands, manual steps, changed files, confusing steps, errors and rework. Separate active effort, setup, elapsed time and blocked waiting. The types-only wall-clock observation above is not a runtime measurement or a productivity comparison.
