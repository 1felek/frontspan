# Sprint 3 — Deterministic code generation

Status: Complete within the verified subset at main `3aeef17eec0e97cb0b45a63c7d24ede334f4abc3`. [#55](https://github.com/1felek/frontspan/issues/55) holds the approved scope and handoff; the [exit report](../testing/SPRINT-03-EXIT.md) records the exact evidence. The [prior implementation snapshot](https://github.com/1felek/frontspan/blob/cee22742ea0f5e270540732c96896a3905287175/docs/planning/SPRINT-03.md) is preserved at PR #71.

## Entry evidence

- [Sprint 1 foundation](SPRINT-01.md) completed; private Core and CLI remain unpublished.
- [Sprint 2 exit](../testing/SPRINT-02-EXIT.md) completed in [PR #59](https://github.com/1felek/frontspan/pull/59) at `f08546c74dd8b065adf8700bae82556471d0f633`. The production importer is verified only for original Swagger 2.0 JSON/YAML on macOS with the reviewed sandbox profile. OpenAPI 3.x is deferred, not converted; unsupported hosts fail closed.
- [#60](https://github.com/1felek/frontspan/issues/60) delivered the private deterministic planner and in-memory artifact finalizer in [PR #69](https://github.com/1felek/frontspan/pull/69). The recorded native CI and independent review passed; the issue records 38 fresh focused tests. The emitter is not part of this merge.

## Work packages

| Issue                                                | Owner   | Slice                                          | Delivery                                           |
| ---------------------------------------------------- | ------- | ---------------------------------------------- | -------------------------------------------------- |
| [#60](https://github.com/1felek/frontspan/issues/60) | A       | Planner and artifact finalizer                 | [#69](https://github.com/1felek/frontspan/pull/69) |
| [#61](https://github.com/1felek/frontspan/issues/61) | B       | Types and barrels                              | [#73](https://github.com/1felek/frontspan/pull/73) |
| [#62](https://github.com/1felek/frontspan/issues/62) | C       | Independent fixtures and consumer expectations | [#72](https://github.com/1felek/frontspan/pull/72) |
| [#63](https://github.com/1felek/frontspan/issues/63) | A       | Early actual generated consumer                | [#74](https://github.com/1felek/frontspan/pull/74) |
| [#64](https://github.com/1felek/frontspan/issues/64) | A       | Minimal native Fetch runtime                   | [#75](https://github.com/1felek/frontspan/pull/75) |
| [#65](https://github.com/1felek/frontspan/issues/65) | B       | Typed service emitter                          | [#76](https://github.com/1felek/frontspan/pull/76) |
| [#66](https://github.com/1felek/frontspan/issues/66) | C       | Zod schemas                                    | [#77](https://github.com/1felek/frontspan/pull/77) |
| [#67](https://github.com/1felek/frontspan/issues/67) | C       | TanStack Query helpers                         | [#79](https://github.com/1felek/frontspan/pull/79) |
| [#68](https://github.com/1felek/frontspan/issues/68) | A, B, C | Real importer-to-consumer exit                 | [#78](https://github.com/1felek/frontspan/pull/78) |

All deliveries are merged and the corresponding issues are closed. The six-case #63 offline TypeScript milestone, the real importer matrix, and the synthetic runtime matrix are distinct evidence. The private public-direct Fetch slice and approved Zod/Query graphs do not certify a browser, Next.js or mounted React hooks.

## Exit and non-goals

The [exit report](../testing/SPRINT-03-EXIT.md) records the original Swagger JSON/YAML matrix and a separate admitted public-direct contract, both through real macOS import, repeated generation and execution. The [Sprint 4 proposal](SPRINT-04-PROPOSAL.md) remains unapproved and inactive.

No new dialect research, remote import, sync/apply engine, Studio, proxy/auth, publishing or deployment in this sprint. Linux [#57](https://github.com/1felek/frontspan/issues/57) and Windows [#58](https://github.com/1felek/frontspan/issues/58) remain general MVP availability prerequisites, not blockers for synthetic codegen. Follow the [delegated development policy](AUTONOMOUS-DEVELOPMENT.md) and issue-specific approval gates.
