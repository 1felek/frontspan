# Sprint 6 adoption guide — PARTIAL

For [#109](https://github.com/1felek/frontspan/issues/109). This guide covers private package verification and manual adoption in the synthetic North Quay Supply Next.js 16 App Router app. It is not a release, a supported public installer, or an end-to-end pilot. The adoption recipe is from open [PR #112](https://github.com/1felek/frontspan/pull/112), not from `main`.

## Follow the pinned recipes

1. **Packages — landed #105.** Follow the [package verification and handoff at `71ef6fdb9e899876e5824f7fce588d3c2e8b57db`](https://github.com/1felek/frontspan/blob/71ef6fdb9e899876e5824f7fce588d3c2e8b57db/docs/testing/SPRINT-06-PACKAGES.md) for producer commands, hashes and the offline package smoke. The [#105 completion record](https://github.com/1felek/frontspan/issues/105) reports matching hashes and four fresh npm/pnpm installs across both Node pins after landing. Use the verified Core, CLI and Commander archives; the smoke is not the Next.js install recipe.
2. **Baseline — no Frontspan.** Use the [standalone control at `34397d67d31e6b80d5ddbc5fa971461f5a7b6b20`](https://github.com/1felek/frontspan/blob/34397d67d31e6b80d5ddbc5fa971461f5a7b6b20/fixtures/projects/existing-next/README.md) to verify the existing app in a clean external directory. Establish the production behavior before adoption, not just a passing build.
3. **Adoption — #106 candidate, not merged.** In a checkout of [the integration recipe at `49d5bbe3d0748eb6c0440a453fed47395c9cdc32`](https://github.com/1felek/frontspan/blob/49d5bbe3d0748eb6c0440a453fed47395c9cdc32/fixtures/projects/existing-next-integration/README.md), follow the fixture instructions from archive verification through the post-adoption production run. The candidate records local macOS arm64 verification with Node `24.22.3` and npm `11.19.1` for the app. Before and after adoption, typecheck and production build passed; the page and stylesheet returned `200`, the page retained all three items and the 2-of-3 reorder summary, and an unknown route returned `404`. The installed CLI reported `0.0.0`; `doctor` and `validate` both exited `0`. No application runtime operation was exercised.

## Manual work and observed friction

- **Stage and verify artifacts.** The archives are not in Git. Obtain the retained set or rebuild using the pinned producer and a populated pnpm store; an empty store cannot bootstrap offline. Commander is a repack, not interchangeable with a registry tarball. Keep the artifacts beside the external app as the recipe shows, and stop on any checksum mismatch. The initial locked install may contact npm for the existing app dependencies; the Frontspan adoption install uses offline mode with lifecycle scripts disabled.
- **Reconcile exact pins and tarball resolutions.** The fixture first has npm record tarball integrity, then changes the three development declarations to exact versions and lets npm reconcile the lock before a fresh locked install. `doctor` does not accept temporary `file:` declarations as exact pins. Keep Commander as the direct development pin used to resolve the CLI dependency, and retain the sibling archives referenced by the lock. Do not hand-edit the lock or use scaffold commands as installers.
- **Add config and check the actual install.** Copy the minimal v1 `frontspan.config.json` and run the installed binary against the canonical app root. The only lasting input changes in the external app were the config, three development pins, and corresponding npm lock records. Existing sources, scripts, dependency pins and baseline lock entries were preserved. `doctor` is not a substitute for checking the installed tree or rebuilding and serving the app.
- **Read the review at the right commit.** The independent review relayed on #112 reproduced the workflow at earlier head `0d90a69687fdef66b3c9796b2722fe8564723634`. It noted that the verifier could require both Frontspan module keys from `doctor`; the pinned candidate adds that assertion. The earlier verdict and CI do not attest to the updated candidate or constitute the #109 clean-room result.

### Recorded refusal checks

Use the linked fixture verifier in a disposable copy. These controls returned exit `2`; recover by restoring the valid input and rerunning the positive checks, not by weakening validation.

| Control                                   | Diagnostic and recovery                                                                                                                                         |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Select `app/` instead of the project root | `MANIFEST_MISSING` from `doctor`, `CFG_MISSING_ROOT` from `validate`. Select the canonical app root.                                                            |
| Add a second manager lock marker          | `MANAGER_AMBIGUOUS` from `doctor`. Remove the test marker and keep the authoritative npm lockfile.                                                              |
| Use a non-string project name             | `CFG_SCHEMA_INVALID` from `validate`. Restore the valid config.                                                                                                 |
| Pin a preset without evidence             | `CFG_PRESET_EVIDENCE` from `validate`. Keep this fixture unpinned; a project that needs a preset must obtain independently approved evidence, not fabricate it. |

## Not executable yet

- [#107](https://github.com/1felek/frontspan/issues/107): operation selection, generation and use of emitted TypeScript await an approved app-facing handoff. The package smoke does not supply that workflow. The existing local Swagger 2.0 importer evidence is macOS-only; it does not establish support for Linux, Windows, OpenAPI 3.x or remote inputs.
- [#108](https://github.com/1felek/frontspan/issues/108): the production validated GET and its malformed-response, cancellation and normalized-error checks await reviewed runtime admission and instructions. The inventory page is local data, not a Frontspan GET.
- **Final independent clean-room (#109): pending #108.** A separate non-author must start from a clean external app and use only the finalized guide and approved, pinned artifacts. Record undocumented steps and blockers rather than silently using author assistance; rerun affected steps after fixes. Candidate verification and review are not that exercise.

## Measurement plan — no results yet

Use the [pilot measurement protocol](PILOT-MEASUREMENT.md) separately. The untouched app is a starting point, not a manual implementation of the GET. Once the endpoint is available, compare both approaches from the same baseline using the same approved endpoint, acceptance checks and assistance rules. Log commands, manual steps, changed files, confusing steps, errors and rework. Separate active effort, setup, elapsed time and blocked waiting. This guide records no timings or productivity gains.
