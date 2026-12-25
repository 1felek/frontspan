# Roadmap

Logical sprint groups, not calendar commitments. Status reflects verified delivery, not a percentage of total effort. Refine sizing from implementation and pilot evidence.

| Sprint | Outcome                                                                                                                                     | Status                                                                             |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 0      | Reviewed product baseline, technical research, ADRs and actionable foundation backlog                                                       | [Complete](SPRINT-00.md)                                                           |
| 1      | Monorepo, CI, core configuration, CLI and preset foundation                                                                                 | [Complete](SPRINT-01.md) within foundation limits                                  |
| 2      | Offline contract import, reference resolution, IR and operation selection                                                                   | [Complete](../testing/SPRINT-02-EXIT.md) for the verified Swagger 2.0/macOS scope  |
| 3      | Generated types/services/Zod/query and Fetch contracts; importer and synthetic integration                                                  | [Complete](../testing/SPRINT-03-EXIT.md) within the verified subset                |
| 4      | Contract snapshots, read-only diff and recoverable offline Sync                                                                             | [Complete](../testing/SPRINT-04-EXIT.md) within the verified private offline scope |
| 5      | Local Studio read-only milestone; bounded config editing conditional                                                                        | Deferred; see the [backlog](STUDIO-FUTURE-BACKLOG.md)                              |
| 6      | Private types-only adoption in an existing Next.js app (reduced scope)                                                                      | Implemented and verified on macOS; [exit record](../testing/SPRINT-06-EXIT.md)     |
| Later  | Validated runtime request ([#108](https://github.com/1felek/frontspan/issues/108)), basic server proxy, existing auth integration and pilot | Planned, not scheduled; D-09, D-11, D-12, MVP gates                                |

Sprint 3 delivered the planner, TypeScript emission and offline consumers, followed by service and helper integration. See the [approved scope #55](https://github.com/1felek/frontspan/issues/55) and [Sprint 3 delivery plan](SPRINT-03.md). The reduced initial import scope does not remove the version-aware IR. OpenAPI 3.x is deferred and requires its own approved compatibility work.

[Linux #57](https://github.com/1felek/frontspan/issues/57) and [Windows #58](https://github.com/1felek/frontspan/issues/58) validator isolation are prerequisites for general MVP availability, not for starting codegen. Package publishing, application compatibility and pilot evidence remain separate gates.

Aim for early end-to-end synthetic vertical slices rather than building isolated packages in full. Independent research can run in parallel; implementation must respect accepted contracts. Proxy threat modeling began in Sprint 0 even though integration is later.

V2: composite BFF/security. V3: application toolkit/mocks/observability. V4: managed resources. Replan after pilot.
