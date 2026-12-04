# Sprint 2 proposal — offline OpenAPI import and operation selection

**Historical proposal; Sprint 2 has completed.** The initial plan below is retained for traceability. The actual approved dialect and host scope is narrower: see the [Sprint 2 import addendum](../decisions/ADR-017-sprint-02-import-addendum.md) and [verified exit report](../testing/SPRINT-02-EXIT.md). Issues #45–#49 are closed, and [Sprint 3](SPRINT-03.md) is active. This proposal is not authorization to reopen deferred dialect research.

| Order | Work item | Acceptance evidence |
|---|---|---|
| 1 | Compare offline parser adapters and dialect fixtures | Compare equivalent Swagger 2.0, OAS 3.0 and 3.1 inputs in JSON/YAML. Record exact candidate versions, license, defaults, supported cases and limits; reject oversized or unsupported input. Obtain approval before adding any dependency. |
| 2, after 1 | Confine document and reference resolution | Only explicit local roots; no remote or network fallback. Test pointers, missing and transitive references, symlink confinement and bounded cycles. |
| 3, after 1–2 | Normalize a finite source graph and operation catalog | Preserve stable source IDs, provenance, methods, paths, parameter/security inheritance and response media/status. Preserve supported composition and directional schemas or diagnose unsupported semantics. No parser objects in public contracts. |
| 4, after 3 | Materialize explicit selection and its model dependencies | Only selected operations become endpoints. Retain required transitive models, terminate on recursion, reject unsupported selected semantics with stable diagnostics. |
| 5, after 1–4 | Verify a repeatable offline integration and publish a support report in the repo | Run a synthetic config and approved source through selected IR twice. Compare graph, selection and diagnostics; distinguish verified dialect/features from deferred cases. |

Decision requested: accept or revise these five dependent slices. Security-critical decisions, new public contracts and dependency choices still require separate approval. Remote imports, code generation, sync, Studio, runtime proxy, release and deployment are out of scope. No estimates or implementation dates are implied.
