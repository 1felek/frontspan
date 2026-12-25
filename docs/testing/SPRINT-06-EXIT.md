# Sprint 6 exit — private types-only adoption

**Scope: the maintainer's [reduced Sprint 6](https://github.com/1felek/frontspan/issues/104#issuecomment-7831614134).** A developer can install a private Frontspan build in an existing Next.js app on macOS, generate TypeScript types for one selected Swagger 2.0 operation, and build the app with them. Runtime calls were deferred, not completed. Formal closure is tracked in [#110](https://github.com/1felek/frontspan/issues/110).

## Acceptance matrix

| Outcome                                                                                             | Evidence                                                                                                                                                                                     | Status                          |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| Installable private packages with licenses                                                          | [#105](https://github.com/1felek/frontspan/issues/105), landed in [#111](https://github.com/1felek/frontspan/pull/111); [package verification](SPRINT-06-PACKAGES.md)                        | Met                             |
| Integration into an existing Next.js app                                                            | [#106](https://github.com/1felek/frontspan/issues/106), landed in [#112](https://github.com/1felek/frontspan/pull/112)                                                                       | Met                             |
| Licensed Swagger 2.0 validator with unchanged isolation; Linux and Windows refused                  | [#118](https://github.com/1felek/frontspan/issues/118#issuecomment-8045429344), landed in [#119](https://github.com/1felek/frontspan/pull/119) as `8602da0a4ace5ec6b53c6f5412c4c22b92bea8e3` | Met                             |
| Consented first write, ownership lock, local check, installed recovery and Next.js production build | [#107](https://github.com/1felek/frontspan/issues/107#issuecomment-8046366780), landed in [#120](https://github.com/1felek/frontspan/pull/120) as `f57cfa87cd3d5c85e905e6bea05f12cd29c3790c` | Met on Node 24.22.3 and 26.13.1 |
| Independent types-only clean-room                                                                   | [#120 evidence](https://github.com/1felek/frontspan/pull/120#issuecomment-8046083308), on the tree that landed                                                                               | Met on both Node versions       |
| Existing offline Sync behavior preserved                                                            | #86 workflow, 20/20 on both Node versions at the landed commit                                                                                                                               | Met                             |
| Guide reconciled with landed behavior                                                               | [Adoption guide](SPRINT-06-ADOPTION.md), delivered by [#115](https://github.com/1felek/frontspan/pull/115)                                                                                   | Met when #115 lands             |
| Validated runtime GET and types-to-runtime handoff                                                  | [#108](https://github.com/1felek/frontspan/issues/108); [offline preparation only](SPRINT-06-HTTP-PREP.md)                                                                                   | **Deferred, not met**           |
| Runtime-enabled clean-room and manual comparison                                                    | [#109](https://github.com/1felek/frontspan/issues/109)                                                                                                                                       | **Deferred, not met**           |

## Review evidence

#119 had native CI, a clean Codex review of its exact head and a separate independent review. Codex did not review #120's approved head because of a usage limit; the maintainer accepted independent review instead, for that PR only. The independent reviewers and clean-room testers were separate agent sessions, not people. Both merges had explicit maintainer approval of the exact head.

## Limits

- **Private only.** Nothing is published, and there is no production admission or supported public installation.
- **macOS only for import.** [Linux #57](https://github.com/1felek/frontspan/issues/57) and [Windows #58](https://github.com/1felek/frontspan/issues/58) remain prerequisites for general MVP availability. Refusal on those hosts is not support.
- **First generation only.** The standalone CLI creates one endpoint's types and barrels. It does not update an existing baseline, generate services, schemas or query helpers, or make requests.
- **Recovery is conservative.** Some interrupted applies are refused rather than recovered, including a stop while a file is being put in place. After a killed apply, later commands do not say that recovery is pending. The [guide](SPRINT-06-ADOPTION.md#recover-an-interrupted-apply) explains what to do.
- **Local consent and checks.** They are not organizational approval or proof that an upstream contract is current.
- **Local evidence.** Installed recovery, archive and sandbox checks do not run in CI.

Known technical debt: line endings in [#122](https://github.com/1felek/frontspan/issues/122), and test, packaging and usability items in [#123](https://github.com/1felek/frontspan/issues/123).
