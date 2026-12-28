# Roadmap

Logical sprint groups, not calendar commitments. Status reflects verified delivery, not a percentage of total effort. Refine sizing from implementation and pilot evidence.

| Sprint    | Outcome                                                                                    | Status                                                                                         |
| --------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| 0         | Reviewed product baseline, technical research, ADRs and actionable foundation backlog      | [Complete](SPRINT-00.md)                                                                       |
| 1         | Monorepo, CI, core configuration, CLI and preset foundation                                | [Complete](SPRINT-01.md) within foundation limits                                              |
| 2         | Offline contract import, reference resolution, IR and operation selection                  | [Complete](../testing/SPRINT-02-EXIT.md) for the verified Swagger 2.0/macOS scope              |
| 3         | Generated types/services/Zod/query and Fetch contracts; importer and synthetic integration | [Complete](../testing/SPRINT-03-EXIT.md) within the verified subset                            |
| 4         | Contract snapshots, read-only diff and recoverable offline Sync                            | [Complete](../testing/SPRINT-04-EXIT.md) within the verified private offline scope             |
| 5         | Local Studio read-only milestone; bounded config editing conditional                       | Deferred; see the [backlog](STUDIO-FUTURE-BACKLOG.md)                                          |
| 6         | Private types-only adoption in an existing Next.js app (reduced scope)                     | Implemented and verified on macOS; [exit record](../testing/SPRINT-06-EXIT.md)                 |
| 7         | Verified Runtime Engineering Foundations                                                   | [Reduced exit approved](../testing/SPRINT-07-EXIT.md) at `bb67b79`; runtime remains in R1      |
| 8         | Offline OpenAPI 3.0.x Import to Deterministic TypeScript                                   | [Private workspace verified](../testing/SPRINT-08-EXIT.md); [complete](SPRINT-08.md)           |
| 9         | Private installed OpenAPI 3.0 types-only workflow and platform readiness                   | [Delivery plan](SPRINT-09.md); installed adoption required, not delivered                      |
| 10        | OpenAPI 3.1.x importer immediately after installed architecture acceptance                 | Required within MVP; separate authorization, 3.2 rejected                                      |
| 11        | Local Studio workflow validation and developer experience                                  | [Compare the guarded stub with CLI first](STUDIO-FUTURE-BACKLOG.md); no activation             |
| R1        | Installed Runtime Delivery and Operational Acceptance                                      | [Original runtime objective](SPRINT-07.md); independently gated regardless of sprint numbering |
| Later MVP | Basic Next.js server proxy, existing authentication integration and broader pilot          | Separate D-09, D-11, D-12 and MVP gates                                                        |

Keep Next.js first and configuration first: Git-tracked modular JSON, framework-independent Core, OpenAPI, Codegen, Sync and HTTP, original contract semantics, shared deterministic emission and recoverable ownership. No compatibility or security downgrade. The [MVP gates](../product/SCOPE.md) stand. R1 does not block offline work or depend on later sprint numbers.

Sprint 3 delivered the planner, TypeScript emission and offline consumers, followed by service and helper integration. See the [approved scope #55](https://github.com/1felek/frontspan/issues/55) and [Sprint 3 delivery plan](SPRINT-03.md). The reduced initial import scope does not remove the version-aware IR. The initial offline slice is not general 3.x support. **OpenAPI 3.1.x remains required follow-on MVP work** under [ADR-016](../decisions/ADR-016-openapi-codegen.md).

[Linux #57](https://github.com/1felek/frontspan/issues/57) and [Windows #58](https://github.com/1felek/frontspan/issues/58) validator isolation are prerequisites for general MVP availability, not for starting codegen. Package publishing, application compatibility and pilot evidence remain separate gates.

Sprint 9 should verify actual installed packages and supported toolchains under [ADR-015](../decisions/ADR-015-toolchain-compatibility.md), not extrapolate from restricted P1. Retain [#122](https://github.com/1felek/frontspan/issues/122) for CRLF-sensitive schema, fixture and license bytes and [#123](https://github.com/1felek/frontspan/issues/123) for timing, CLI diagnostics, recovery and CI coverage. Sprint 11 requires a separate decision on user value, directory-anchored reads, local security and shipping evidence before any Studio activation. No draft replay.

Aim for early end-to-end synthetic vertical slices rather than building isolated packages in full. Independent research can run in parallel; implementation must respect accepted contracts. Proxy threat modeling began in Sprint 0 even though integration is later.

V2: composite BFF, managed sessions and expanded authorization. V3: application toolkit/mocks/observability. V4: managed resources. Replan after pilot.
