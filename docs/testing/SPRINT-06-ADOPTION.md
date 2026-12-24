# Sprint 6 adoption guide — private types-only

For [#109](https://github.com/1felek/frontspan/issues/109). The [approved reduced Sprint 6 scope](https://github.com/1felek/frontspan/issues/104#issuecomment-7831614134) is private macOS standalone types-only adoption in an existing Next.js app. This guide covers landed package and app adoption, the landed types-only generation workflow, and landed offline HTTP preparation. It is not a public contract, a release, or an end-to-end runtime pilot. The [Sprint 6 exit record](SPRINT-06-EXIT.md) summarizes acceptance and deferrals.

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

## #107 project-local npm — landed types-only workflow

Landed in [#120](https://github.com/1felek/frontspan/pull/120) as `f57cfa87cd3d5c85e905e6bea05f12cd29c3790c`, on the licensed validator from [#119](https://github.com/1felek/frontspan/pull/119). The [#107 completion record](https://github.com/1felek/frontspan/issues/107#issuecomment-8046366780) has the landed verification. It replaces the retired, unmerged [#113](https://github.com/1felek/frontspan/pull/113); do not use that candidate or its archives.

The workflow uses a **private standalone CLI archive** built from this repository. The stock CLI from the #105 recipe has no `generate` command. Nothing here is published, and private use does not grant permission to redistribute.

### Prepare the private app and its inputs

Use a non-elevated account on a reviewed macOS host with the `sandbox-exec` worker. Linux and Windows are refused. Follow the [standalone runbook at the landed commit](https://github.com/1felek/frontspan/blob/f57cfa87cd3d5c85e905e6bea05f12cd29c3790c/scripts/first-generation-local/README.md) to set `REPO` (a physical checkout of that commit), `DEPS` (an absolute directory of pinned registry archives), `RUN` (a private physical run directory outside the workspace) and `EXPECTED_SHA256` (the CLI digest in the first row below; the digests printed in the runbook are historical).

| Archive in `RUN`                                                                                    | SHA-256                                                            |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `frontspan-cli-local-0.0.0.tgz`, built from the landed commit                                       | `56a96b4cf0a8aed259a432a80473fa179cc2ce5c5d2eea2ea9a79898c952dc30` |
| `frontspan-core-0.0.0.tgz`, the unchanged [#105 archive](SPRINT-06-PACKAGES.md), not a fresh repack | `5a1de2ac6bba12f55dd004ae5c5013fb6cb4a7765d7fae0eaba3d1d7ca2aab75` |

How to get the inputs:

- **`DEPS`** holds five original npm registry archives: `argparse-3.0.4.tgz`, `commander-15.1.0.tgz`, `js-yaml-5.5.0.tgz`, `jsonschema-1.5.0.tgz` and `typescript-6.0.3.tgz`. Create the directory, then run the runbook's `package.py fetch --standalone "$DEPS"` from `REPO`. This step needs access to the npm registry; it checks each archive against the frozen lockfile. The repacked Commander archive from #105 is not a substitute.
- **Core** can be copied from a retained set or rebuilt. To rebuild it, use a separate checkout of `71ef6fdb9e899876e5824f7fce588d3c2e8b57db` with the install, build and Core `npm pack` commands in the [package record](SPRINT-06-PACKAGES.md#local-producer-and-regression). A rebuild on macOS arm64 with Node `26.13.1` matched the digest above. Do not pack Core from `REPO`, and stop if the digest differs.

With Node `26.13.1` and pnpm `11.29.0`, run `pnpm install --offline --frozen-lockfile --ignore-scripts` and `pnpm build --force` in `REPO`, even if the archives are already packed: the verifier compares them with the build. Build the CLI archive as in the runbook or copy it into `RUN` without repacking. Define `verify_frontspan` from the runbook, run it, and stop on any mismatch. After the build you can switch to either supported Node version for the app; keep the same shell variables and function.

Run `python3 "$REPO/scripts/first-generation-local/stage.py" "$RUN" app` to create a new synthetic app at `"$RUN/app"`. It does not overlay an existing app. For your own clean disposable checkout, author the equivalent files:

| File                                                                                                                                                                                                      | Required input in this recipe                                                                                                                                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`frontspan.config.json`](https://github.com/1felek/frontspan/blob/f57cfa87cd3d5c85e905e6bea05f12cd29c3790c/scripts/first-generation-local/fixture/frontspan.config.json)                                 | `schemaVersion: 1`, project name, `modules.codegen: true`; no presets or selected profile.                                                                                                                                               |
| [`frontspan/resources/widgets.json`](https://github.com/1felek/frontspan/blob/f57cfa87cd3d5c85e905e6bea05f12cd29c3790c/scripts/first-generation-local/fixture/frontspan/resources/widgets.json)           | Resource `widgets`, `kind: "http"`, local `contract.kind: "file"`; omit `upstream`, `direct` and runtime defaults.                                                                                                                       |
| [`frontspan/endpoints/widgets/read.json`](https://github.com/1felek/frontspan/blob/f57cfa87cd3d5c85e905e6bea05f12cd29c3790c/scripts/first-generation-local/fixture/frontspan/endpoints/widgets/read.json) | Select `widgets.read` on `widgets`: `GET /widgets/{id}`, domain `widgets`, name `readWidget`, `execution.mode: "types-only"`, data response, no query helper. This selects an operation for generation; it does not authorize a request. |

Use the [synthetic Swagger 2.0 fixture](https://github.com/1felek/frontspan/blob/f57cfa87cd3d5c85e905e6bea05f12cd29c3790c/scripts/first-generation-local/fixture/frontspan/contracts/widgets.swagger.json), or a local original Swagger 2.0 JSON/YAML file you are authorized to import and store, under `frontspan/contracts/`. Remote inputs, OpenAPI 3.x and conversion are not supported. Keep the checkout and its input, snapshot and output parents ordinary, owned and free of symlinks. Start with empty `src/generated/` and `src/generated/widgets/` parents and no `frontspan/frontspan.lock.json`. Keep handwritten code outside generated ownership.

### Install and validate from the physical app root

Use Node `24.22.3` with npm `11.19.1` or Node `26.13.1` with npm `11.20.0`, and a populated npm cache. The fixture's `packageManager` field names npm `11.19.1`; the commands also passed unchanged with `11.20.0`. They assume the app and both archives are siblings in `RUN`. The staged app is not a Git repository, so first copy its `package.json` and `package-lock.json` somewhere outside the app to compare against later.

```sh
cd "$RUN/app"
PROJECT=$(pwd -P)
npm install --offline --ignore-scripts --engine-strict --strict-peer-deps --no-audit --no-fund \
  --save-dev --save-exact ../frontspan-cli-local-0.0.0.tgz ../frontspan-core-0.0.0.tgz
npm ci --offline --ignore-scripts --engine-strict --strict-peer-deps --no-audit --no-fund
verify_frontspan --consumer "$PROJECT"
./node_modules/.bin/frontspan validate
```

Stop on failure. Review the manifest and npm lock diff. Compare against the copies you made. For the fixture, expect two added development dependencies, seven added lock entries and no changes to the 72 existing non-root entries. Keep both archives at the same relative paths. No override, separate tools install or pnpm install in the app is needed. Use the direct bin. Plain `pnpm exec` refuses an npm-pinned project, and bypassing only the manager check can trigger an implicit install.

The stock #106 `doctor` result does not cover this variant: `doctor` expects exact version pins, not these `file:` pins, and does not attest installed bytes, generation readiness or runtime admission. Do not change the pins to silence it; use installed-byte verification and `validate`.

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

Review the preview, then run apply on a real terminal:

```sh
./node_modules/.bin/frontspan generate --endpoint widgets.read --apply
```

Compare the displayed plan digest with the reviewed preview and type `yes` only if they match. Stop if they differ; do not pipe consent. There is no `--yes`, digest-entry or noninteractive mode. Apply revalidates the exact plan under the writer lock. Core creates `src/generated/widgets/types.ts`, `src/generated/widgets/index.ts` and `src/generated/index.ts`, with `frontspan/frontspan.lock.json` written last. A self-ignored `.cache/frontspan-transactions/.gitignore` also remains; the plan does not list it.

Apply does not edit authored files, adopt occupied output or update an existing baseline. Once output exists, both preview and apply are refused with only `local-state-unavailable`. Do not remove a lock or generated files to force a retry.

If apply succeeds, run the local check. Add `app/widget-input.ts` and edit `app/page.tsx` as in the runbook to consume `ReadWidgetInput` via an `import type` from the generated domain barrel. Build with the app's unchanged scripts and check again:

```sh
./node_modules/.bin/frontspan generate --endpoint widgets.read --check
# Add the handwritten type usage before running the build checks.
export NEXT_TELEMETRY_DISABLED=1
npm run typecheck
npm run build
./node_modules/.bin/frontspan generate --endpoint widgets.read --check
```

`clean` means the pinned local inputs, lock and generated bytes agree. It is not organizational approval, protected-base enforcement, or proof of runtime behavior. The lock's `toolchain` records the shipped validator (`parser`) and the built-in emitter and output normalization versions; see [Sync v1](../specifications/SYNC-V1.md#toolchain-versions).

### Refusals in this workflow

Refusals exit `2`. Some codes cover several causes, so do not guess from the code alone.

| Code                            | What it means here                                                                                                                                                                                                                                                                                     |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `interactive-terminal-required` | Apply or recovery was run without a terminal, for example with piped input. Nothing was changed.                                                                                                                                                                                                       |
| `not-approved`                  | You did not type exactly `yes`. Nothing was changed by that command.                                                                                                                                                                                                                                   |
| `local-state-unavailable`       | The checkout is not in the state this command needs. Output may already exist, an apply may have been interrupted, or an input may be missing or unsafe. From `--recover`, the private recovery directory is missing or its contents are unusable; check `HOME`, then follow the numbered steps below. |
| `no-matching-local-receipt`     | `--recover` found no retained attempt for this checkout, endpoint and `HOME`. This is expected after a successful apply or recovery. If an apply was interrupted, it does not mean nothing is pending: check that `HOME` and the endpoint are the same as before.                                      |
| `TX_BUSY`                       | Another writer may be running; let it finish. If nothing is running, an earlier recovery was probably interrupted and waiting will not help: follow the numbered steps below. This code does not prove a safe abort.                                                                                   |
| `TX_CONFLICT` from `--recover`  | The files do not match a state Core can undo safely. Someone may have edited them, or the process may have stopped while a file was being put in place.                                                                                                                                                |
| `TX_MANUAL` from `--recover`    | Recovery evidence is missing or ambiguous, for example because the process stopped before the project lock was created or during staging.                                                                                                                                                              |
| `TX_INVALID` from `--recover`   | The project lock cannot be authenticated, for example because the process stopped before it was fully written.                                                                                                                                                                                         |
| `snapshot-not-readable`         | The snapshot is not staged, or cannot be read. Export, review and stage it as described above.                                                                                                                                                                                                         |

### Recover an interrupted apply

An apply finished only if it printed `Local generation applied.` If it was interrupted, or its output was lost, do not run apply again. From the same physical app root, with the same `HOME`, first run `--check`: `clean` means the files were written. Any refusal means the result is unknown. The CLI does not say that recovery is pending ([#123](https://github.com/1felek/frontspan/issues/123)), so ask for it explicitly on a terminal:

```sh
./node_modules/.bin/frontspan generate --endpoint widgets.read --recover
```

The prompt shows only the checkout, the endpoint and one action, not a file list or digest. Nothing changes until you type `yes`; consent only if the action fits what happened:

- **`discard`:** no generated file was put in place. Only the attempt's temporary files and lock are removed.
- **`rollback`:** some or all files were put in place, but the attempt was not committed. Core removes the files that attempt created.
- **`cleanup`:** the attempt was already committed. Only its leftovers are removed and the generated files stay; run `--check` afterwards.

After `Local recovery completed`, the staged snapshot is still in place. After a discard or rollback, start again with a fresh preview, then apply. If the CLI instead reports that it cleared its own refused attempt, let any competing writer finish and review a fresh plan.

Do not interrupt `--recover`. A recovery stopped partway may already have removed generated files, and the CLI then refuses to continue it (`TX_BUSY`).

**Some interruptions cannot be recovered with the CLI.** For example, Core creates each file with a temporary second link and refuses to guess if the process stops before that link is removed (`TX_CONFLICT`). It also refuses if the process stops before the project lock is complete (`TX_MANUAL` or `TX_INVALID`) or during staging (`TX_MANUAL`). These refusals are deliberate, and the refused command itself changes nothing. If recovery is refused, or reports that cleanup is incomplete:

1. Leave that checkout and `~/.frontspan-first-generation-v1` as they are. Do not move, delete or edit files, links or locks to get past the refusal.
2. To continue working, start from a clean checkout at a different path and repeat the install, export, staging and preview steps. For the fixture, run `stage.py "$RUN" app2`, which keeps the archive paths valid. Private recovery records are kept per checkout path.
3. Ask a Frontspan maintainer to inspect the original. Share the exact command and refusal code, not contracts, snapshots or the private receipt.

The receipt and claim in that directory are recovery custody, not permission to apply; keep them out of Git. This workflow coordinates cooperative writers. It is not multi-file atomicity or a power-loss guarantee.

### Current evidence

- **Landed checks:** the installed recovery pipeline, Next.js `16.5.1` typecheck and production build, sandbox probes and the #86 workflow passed on both Node pins from a clean build of `f57cfa87cd3d5c85e905e6bea05f12cd29c3790c`.
- **Independent clean-room:** a separate agent session, not the author, passed on both pins at `bbd9451d8ec5ed78cb056c3f094b0ece32bfe358`, whose tree is identical to the landed commit. It built its own archive, which matched the digest above. All 72 existing non-root npm lock entries were unchanged and 7 were added. Declined consent, noninteractive apply, duplicate staging and repeat apply were refused without changing the app. It did not exercise recovery; the installed pipeline does.
- **Guide-only replay:** another separate agent session followed [this guide at `43cb8a5`](https://github.com/1felek/frontspan/blob/43cb8a562f9a081afe9e0956700f8a02a0fa627c/docs/testing/SPRINT-06-ADOPTION.md) and the landed runbook. It was given the registry and Core archives. The install, generation, check and Next.js build passed on both pins, and the refusals changed nothing. It then killed five applies on Node `24.22.3` at chosen points. One was recovered by rollback, followed by a successful new apply. Four were refused unchanged: three `TX_CONFLICT`, one `TX_MANUAL`. The input, refusal and recovery instructions above were rewritten from its findings.
- **Guide retest:** the same session followed the [rewritten text at `6fd71a2`](https://github.com/1felek/frontspan/blob/6fd71a295c72392b0242bdc3c38cd79389418880/docs/testing/SPRINT-06-ADOPTION.md) on Node `26.13.1`. It fetched the registry archives and rebuilt Core and the CLI itself, with matching digests. Discard, rollback and cleanup each succeeded, and it continued from a second clean checkout after a refusal. Its corrections to the refusal table are included above. Kill points in both runs were deliberate, so neither shows a failure rate.

| Output, identical on both pins            | SHA-256                                                            |
| ----------------------------------------- | ------------------------------------------------------------------ |
| Staged `widgets` snapshot                 | `2ae468de0203da76966f441185c76ed3b0466e06780847b0cc7ccac77e1209ef` |
| Generated `frontspan/frontspan.lock.json` | `7b58cf4ca925c6dc8349386462fdea482503f78e7dfef5eeff194251249b157d` |

These are local macOS arm64 results. Hosted CI runs the unit and package smoke suites on Linux, not the installed workflow ([#123](https://github.com/1felek/frontspan/issues/123)).

### Historical measured replay — retired candidate

One earlier non-author replay was timed on Node `24.22.3`, using the retired #113 candidate at `118b513fc4d601ded27bce73749f3e2a48ed4de5`. That carrier bundled the previous validator and was never cleared for redistribution. The user-facing steps are the same, but the time has not been measured again.

- **102.157 seconds wall clock:** from just after private scratch allocation through the successful post-build check. Includes an initial failed no-build verification, bootstrap, orchestration, reviews and edits. Excludes preflight, initial allocation and write-up.
- **13 top-level consumer commands:** 3 install/verification, 7 validation/generation, and 3 app/post-check.
- **11 separate setup/verification commands:** run directory, source export and extraction, archive copy, checksum, initial failed verifier, workspace install, forced build, successful verifier, and `stage.py`.
- **8 separate manual actions:** review the manifest/lock diff, review the snapshot, compare the reported and staged paths, review the preview, compare the live plan, consent at the terminal, add `app/widget-input.ts`, and edit `app/page.tsx`.

This is not an active-effort or productivity measurement, and no equivalent manual integration was timed.

## Private compatibility and public release gates

The [Configuration v1 notes](../specifications/CONFIGURATION-V1.md#compatibility-and-versioning) apply only to this private implementation. Runtime `ResourceConfig` still requires `upstream`; authored loaders now return `AuthoredResourceConfig` (including `OfflineResourceConfig`), so narrow before dereferencing `upstream` or passing the value to runtime code. Handle `types-only` explicitly in exhaustive execution-mode switches. Old v1 readers reject the new documents; the unchanged `schemaVersion: 1` does not imply compatibility. Do not introduce schema v2 or change package versions now.

Before any supported public release, resolve applicable first- and third-party license/notice obligations for the exact packed bytes. Treat the widened loader and execution-mode unions as breaking TypeScript API changes (major for a stable package); approve the public package/version strategy and either an explicit reader compatibility policy or, if the version must distinguish the full document language, a new schema version with a documented migration. Verify the supported host and consumer matrix, package inventory and provenance and obtain separate release approval under [ADR-015](../decisions/ADR-015-toolchain-compatibility.md). This is private macOS evidence only; [Linux #57](https://github.com/1felek/frontspan/issues/57) and [Windows #58](https://github.com/1felek/frontspan/issues/58) remain general MVP prerequisites.

## Runtime-enabled clean-room is separately deferred

- **#108 offline preparation — landed in [#114](https://github.com/1felek/frontspan/pull/114).** The [HTTP evidence at `da3ed5415e6e58a1413f09b5710ad96bfdc9280e`](https://github.com/1felek/frontspan/blob/da3ed5415e6e58a1413f09b5710ad96bfdc9280e/docs/testing/SPRINT-06-HTTP-PREP.md) records the private HTTP license fix, eight offline external package installs across the two Node pins, and earlier injected-Fetch controls. [#108](https://github.com/1felek/frontspan/issues/108) still needs the reviewed runtime handoff and independent admission. No target or browser origin was authorized and no production validated GET, malformed-response, cancellation, or normalized-error behavior was demonstrated in the app. The #106 inventory page is local data; the #107 build verifies types, not an API call.
- **Runtime-enabled independent clean-room ([#109](https://github.com/1felek/frontspan/issues/109)): deferred, not satisfied by the accepted private types-only replays.** After the reviewed types-to-runtime ownership handoff and #108 admission, a non-author must start from a clean external app and use only the finalized guide and approved, pinned artifacts. Build and run the production app, verify the admitted validated GET and failure controls, and record undocumented steps and blockers rather than using author assistance. Rerun affected steps after fixes. It is not part of the reduced [#110](https://github.com/1felek/frontspan/issues/110) exit.

## Runtime measurement plan — no comparison yet

Use the [pilot measurement protocol](PILOT-MEASUREMENT.md) separately. The untouched app is a starting point, not a manual implementation of the GET. Once the endpoint is available, compare both approaches from the same baseline using the same approved endpoint, acceptance checks and assistance rules. Log commands, manual steps, changed files, confusing steps, errors and rework. Separate active effort, setup, elapsed time and blocked waiting. The types-only wall-clock observation above is not a runtime measurement or a productivity comparison.
