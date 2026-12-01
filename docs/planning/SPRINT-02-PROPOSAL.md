# Sprint 2 proposal — offline OpenAPI import and operation selection

**For maintainer review only.** Depends on acceptance of the [Sprint 1 exit](SPRINT-01.md) in [#27](https://github.com/frontspan/frontspan/issues/27). No Sprint 2 task is claimed or authorized by this document. Start with synthetic fixtures and the [IR v1 contract](../specifications/IR-V1.md).

| Order | Work item | Acceptance evidence |
|---|---|---|
| 1 | Compare offline parser adapters and dialect fixtures | Compare equivalent Swagger 2.0, OAS 3.0 and 3.1 inputs in JSON/YAML. Record exact candidate versions, license, defaults, supported cases and limits; reject oversized or unsupported input. Obtain approval before adding any dependency. |
| 2, after 1 | Confine document and reference resolution | Only explicit local roots; no remote or network fallback. Test pointers, missing and transitive references, symlink confinement and bounded cycles. |
| 3, after 1–2 | Normalize a finite source graph and operation catalog | Preserve stable source IDs, provenance, methods, paths, parameter/security inheritance and response media/status. Preserve supported composition and directional schemas or diagnose unsupported semantics. No parser objects in public contracts. |
| 4, after 3 | Materialize explicit selection and its model dependencies | Only selected operations become endpoints. Retain required transitive models, terminate on recursion, reject unsupported selected semantics with stable diagnostics. |
| 5, after 1–4 | Verify a repeatable offline integration and publish a support report in the repo | Run a synthetic config and approved source through selected IR twice. Compare graph, selection and diagnostics; distinguish verified dialect/features from deferred cases. |

Decision requested: accept or revise these five dependent slices. Security-critical decisions, new public contracts and dependency choices still require separate approval. Remote imports, code generation, sync, Studio, runtime proxy, release and deployment are out of scope. No estimates or implementation dates are implied.
