# Sprint 3 — Deterministic code generation

Status: Active. [#55](https://github.com/1felek/frontspan/issues/55) holds the approved scope, private handoff and live assignments. This implementation snapshot is anchored to main `5926543b9c293495783d846eba1fd2ecf5622f91` (2026-12-04). Issue comments and verified merged PRs remain authoritative for subsequent progress.

## Entry evidence

- [Sprint 1 foundation](SPRINT-01.md) completed; private Core and CLI remain unpublished.
- [Sprint 2 exit](../testing/SPRINT-02-EXIT.md) completed in [PR #59](https://github.com/1felek/frontspan/pull/59) at `f08546c74dd8b065adf8700bae82556471d0f633`. The production importer is verified only for original Swagger 2.0 JSON/YAML on macOS with the reviewed sandbox profile. OpenAPI 3.x is deferred, not converted; unsupported hosts fail closed.
- [#60](https://github.com/1felek/frontspan/issues/60) delivered the private deterministic planner and in-memory artifact finalizer in [PR #69](https://github.com/1felek/frontspan/pull/69). The recorded native CI and independent review passed; the issue records 38 fresh focused tests. The emitter is not part of this merge.

## Work packages

| Issue                                                | Owner   | Slice                                          | Snapshot status                                                                                 |
| ---------------------------------------------------- | ------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| [#60](https://github.com/1felek/frontspan/issues/60) | A       | Planner and artifact finalizer                 | Merged and closed                                                                               |
| [#61](https://github.com/1felek/frontspan/issues/61) | B       | Types and barrels                              | Implementation reported; scoped PR pending                                                      |
| [#62](https://github.com/1felek/frontspan/issues/62) | C       | Independent fixtures and consumer expectations | Recursive negative assertion corrected and verified in a disposable snapshot; scoped PR pending |
| [#63](https://github.com/1felek/frontspan/issues/63) | A       | Early actual generated consumer                | Pre-merge replay passed 6/6 on both Node pins; merged deliveries and final acceptance pending   |
| [#64](https://github.com/1felek/frontspan/issues/64) | A       | Minimal native Fetch runtime                   | Contract approved; implementation pending                                                       |
| [#65](https://github.com/1felek/frontspan/issues/65) | B       | Typed service emitter                          | Requires approved runtime/types and real integration                                            |
| [#66](https://github.com/1felek/frontspan/issues/66) | C       | Zod schemas                                    | Exact dependency approved; sequencing/metadata coordination pending                             |
| [#67](https://github.com/1felek/frontspan/issues/67) | C       | TanStack Query helpers                         | Exact graph approved; service/validation integration gates remain                               |
| [#68](https://github.com/1felek/frontspan/issues/68) | A, B, C | Real importer-to-consumer exit                 | Pending verified slices                                                                         |

## Early milestone and boundaries

Generate from independently authored selected IR, compare allocated paths and exports, compile actual emitted TypeScript using the pinned compiler, and run an offline consumer. Test deterministic output under supported semantic reorder, recursion, absence versus null, omitted unselected models, and terminal diagnostics without partial artifacts. The recorded #63 disposable replay with networking denied passed six cases on each of macOS Node 24.22.3 and 26.13.1, including both minimal and recursive consumers and four terminal no-stage cases. The emitter and fixtures must still merge and the gate must be rerun from those deliveries; this is not native #63 CI or service, validation or React hook runtime evidence. This milestone does not require Fetch, Zod or TanStack Query.

The #64 contract is approved for the documented credential-free public-direct HTTPS, identity-mapping subset with mandatory validation and fixed limits. It is not an implemented or published runtime. The #66 Zod `4.6.7` and #67 React Query `5.108.4` exact reviewed graphs are approved for the documented test/generated-consumer boundary; they are not yet adopted on the snapshot main. Agent A coordinates metadata and lockfile edit windows. No general React/Next.js or mounted-hook compatibility claim follows from a typecheck or QueryClient test.

## Exit and non-goals

Use the real supported importer and effective generation settings, plan and emit twice, compare final bytes/digests, compile and execute a representative consumer, and report the exact positive/negative and skipped matrix. Runtime and helper slices must meet their own acceptance criteria; any deferral needs an explicit maintainer decision, not a silent pass.

No new dialect research, remote import, sync/apply engine, Studio, proxy/auth, publishing or deployment in this sprint. Linux [#57](https://github.com/1felek/frontspan/issues/57) and Windows [#58](https://github.com/1felek/frontspan/issues/58) remain general MVP availability prerequisites, not blockers for synthetic codegen. Follow the [delegated development policy](AUTONOMOUS-DEVELOPMENT.md) and issue-specific approval gates.
