# Sprint 1 — Foundation engineering

Status: Complete within the foundation scope. Foundation implementation merged (#20–26, including parallel issues #37 and #38). The [#27 integration gate](https://github.com/1felek/frontspan/issues/27) passed on `7296e9f0225da8d5829c9cc1632489d004107b50` and was closed. The [Sprint 2 exit](../testing/SPRINT-02-EXIT.md) and [active Sprint 3](SPRINT-03.md) record later delivery. The evidence below is preserved as the Sprint 1 snapshot, not a statement of current total test counts or importer capabilities.

| Task                                                         | Issue | Dependencies                                       |
| ------------------------------------------------------------ | ----- | -------------------------------------------------- |
| S1-01 Workspace and toolchain bootstrap                      | #20   | S0-10                                              |
| S1-02 CI and repository quality gates                        | #21   | #20 (bootstrap CI co-developed as described below) |
| S1-03 Core configuration schema and loader                   | #22   | #20, #21                                           |
| S1-04 Preset resolution and effective policy                 | #23   | #22                                                |
| S1-05 Config edit, migration and revision foundation         | #24   | #22, #23                                           |
| S1-06A Read-only Commander CLI foundation (parallel, B)      | #37   | #10, #22, #23                                      |
| S1-07A Read-only inspection and scaffold plans (parallel, C) | #38   | #10, #22, #23                                      |
| S1-06 CLI foundation and offline validation                  | #25   | #22–24, #37                                        |
| S1-07 Incremental install and scaffold planning              | #26   | #24, #25, #38                                      |
| S1-08 Foundation integration and Sprint 2 gate               | #27   | #21, #24, #26                                      |

## Bootstrap gate

To avoid a CI bootstrap dependency cycle, S1-01 includes the minimal PR CI required to validate its own root scripts (lint, typecheck, test, build, frozen install). S1-02 expands this into matrix/quality gates after #20 merges. This is a sequencing clarification, not permission to bypass review or CI. If required CI or review gates cannot run, stop and report. #21 CI foundation completed; the trusted review gate follow-up [#33](https://github.com/frontspan/frontspan/issues/33) was closed as not planned; it is not active enforcement. The maintainer accepted the reduced-assurance [delegated development policy](AUTONOMOUS-DEVELOPMENT.md), with native CI and procedural independent review for routine tasks. Organization rulesets/permissions require explicit authorization. Contributor and consumer patches are verified below; npm ownership and release workflow remain separate approval tasks. No publishing.

## Sprint boundary

Foundation only. No OpenAPI parser integration, code generation engine, proxy runtime, Studio UI or release publishing. Synthetic fixtures only. Each issue defines exact acceptance criteria and tests. Do not work ahead on unapproved changes. Agent should use the first eligible issue, separate branch, implementation PR and verified evidence; then proceed in dependency order only when prior work is merged/closed. Review may require human action. No estimates until actual bootstrap results.

## Exit evidence

[PR #43](https://github.com/frontspan/frontspan/pull/43) was squash-merged after [exact-head approval and verification](https://github.com/frontspan/frontspan/pull/43#issuecomment-7312939904). Main and the reviewed head had the identical tree `0ae1f47a97e256ae4aa49f2bb397953113a6ffb0`. All four [native CI jobs](https://github.com/frontspan/frontspan/actions/runs/46644638696) passed. The merged foundation includes the following first-parent squashes:

| Delivery                                                     | Issue → PR                      | Main commit                     |
| ------------------------------------------------------------ | ------------------------------- | ------------------------------- |
| Workspace, CI, strict authored loader                        | #20 → #30; #21 → #32; #22 → #34 | `b3969a4`, `9f37f41`, `42b68f8` |
| Preset verification and effective policy                     | #23 → #36                       | `334d7db`                       |
| Config revision, replacement and recovery (A)                | #24 → #39                       | `0ab64c9`                       |
| Parallel CLI and scaffold planning foundations (B, C)        | #37 → #40; #38 → #41            | `02908d6`, `b45a89d`            |
| Doctor, validation and explicit preset evidence              | #25 → #42                       | `97119db`                       |
| Integrated scaffold service, commands and public Node writer | #26 → #43                       | `7296e9f`                       |

**Audit exceptions:** [#23](https://github.com/frontspan/frontspan/issues/23#issuecomment-7255671500) has a post-merge maintainer disposition, not a pre-merge approval. For [#25](https://github.com/frontspan/frontspan/issues/25#issuecomment-7273480163), the written GitHub approval followed the merge. Neither is retroactive approval or a waiver. Native CI is enforced; independent review is procedural.

| Post-merge verification on a clean worktree        | Result                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Node `26.13.1`, pnpm `11.29.0`, TypeScript `6.0.3` | `pnpm install --offline --frozen-lockfile`, `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm test`, `pnpm build` passed. Both packages were also rebuilt with `pnpm exec turbo run build --force`.                                                                                                                                                                                                                    |
| Configuration and recovery                         | 150 core tests passed, including a direct `pnpm --filter @frontspan/core test` rerun. Confirmed no-write preview, v1 no-op migration, digest-bound replacement, stale-plan rejection and interrupted transactions. Invalid receipts or divergent bytes require manual recovery, not automatic rollback.                                                                                                                        |
| CLI and scaffold                                   | 173 CLI tests passed on each of Node `26.13.1` and `24.22.3` (on 24: `node ../../node_modules/vitest/vitest.mjs run` in `packages/cli`). Existing, absent, empty, conflicting and stale targets covered; real npm/pnpm success and partial failure ran in the reviewed disposable targets with lifecycle scripts disabled. 27 review-policy tests passed on the contributor runtime; the tests do not activate a trusted gate. |
| Packed consumers                                   | `CI=true node scripts/smoke-consumer.mjs` passed on both Node patches after the forced build. Both npm and pnpm installed the real tarballs offline. The checks exercised installed-bin version/doctor/validate, approved external evidence, stale lock and altered preset rejection, and the Node-only writer runtime and declarations.                                                                                       |

**Limits:** These are synthetic fixtures and local artifacts, not registry provenance, production installation or Next.js application certification. Preset evidence and recovery receipts need independent caller trust. Mutations assume cooperating writers on a local POSIX filesystem: no hostile-writer, multi-file atomicity, cross-platform durability or package-manager rollback guarantees. No publishing, deployment or upstream imports. Parser choice, bounded reference handling and IR interoperability remain unverified; see the proposal rather than treating them as delivered.
