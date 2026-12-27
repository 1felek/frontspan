# Open technical decisions

Resolve P0 decisions before the related implementation starts. A proposal below is not accepted by default.

| ID   | Decision                                                                       | Priority           | Needed outcome                                                                    |
| ---- | ------------------------------------------------------------------------------ | ------------------ | --------------------------------------------------------------------------------- |
| D-01 | Node.js, Next.js, React and TypeScript support matrix; App Router/Node runtime | P0                 | supported ranges and compatibility CI                                             |
| D-02 | CLI and Studio stack and local architecture                                    | P0                 | process lifecycle, loopback binding, origin/auth, file watching and conflicts     |
| D-03 | Configuration schema and precedence                                            | P0                 | root/resource/endpoint shape, version migration, hard policy and secret refs      |
| D-04 | OpenAPI versions, parser, remote ref policy                                    | P0                 | compatibility matrix, cycles, unsupported constructs, SSRF controls               |
| D-05 | Normalized IR and schema semantics                                             | P0                 | typed contracts for operations, schemas, mapping, security and diagnostics        |
| D-06 | Generation approach and ownership                                              | P0                 | AST/templates, naming, deterministic emit, stale files, safe writes               |
| D-07 | Contract sync and approval                                                     | P0                 | snapshots/lockfile, diff classification, approval, CI/watch/CLI, rollback         |
| D-08 | HTTP/query and normalized response contracts                                   | P0                 | transport errors, cancellation, retries, binary/204, pagination, cache keys       |
| D-09 | Proxy and existing auth adapter                                                | P0                 | route registry, trust boundaries, auth forwarding, CSRF/SSRF, timeouts            |
| D-10 | Engineering/toolchain/CI/release                                               | P0                 | exact versions, test gates, branch strategy, package scope availability, registry |
| D-11 | Enterprise governance                                                          | P0 for enforcement | CI/runtime controls, non-overridable constraints and threat model                 |
| D-12 | Pilot inputs                                                                   | P0                 | approved anonymized/synthetic fixtures and measurable baseline                    |
| D-13 | Managed session storage and refresh                                            | V2                 | adapters, concurrency, cookies and revocation                                     |
| D-14 | Permission engine and restricted TS                                            | V2                 | policy evaluation and actual isolation model                                      |
| D-15 | Mock topology, observability storage                                           | V3                 | package-local vs optional shared infrastructure, retention and redaction          |
| D-16 | Managed collections/database ownership                                         | V4                 | storage, migrations, authorization and audit                                      |
| D-17 | Shared module distribution                                                     | V2                 | versioned module contracts and sharing mechanism                                  |

Research candidates: Orval, Hey API, Storybook, shadcn/ui, Changesets; future composite/security research may include KrakenD and external auth integrations. Review actual source and licenses; Orval and Hey API research is recorded in [OpenAPI and codegen research](../research/OPENAPI-CODEGEN.md).

## Accepted decision follow-up

D-01 and D-10: architecture and target matrix approved in [ADR-015](ADR-015-toolchain-compatibility.md). The [Sprint 1 exit](../planning/SPRINT-01.md) records exact toolchain and foundation CI/packed consumer evidence. Broader application compatibility, npm namespace, registry provenance, publishing bootstrap and release validation remain open; do not interpret the foundation evidence as certification.

D-04: [ADR-016](ADR-016-openapi-codegen.md) is narrowed for the initial importer by the [Sprint 2 addendum](ADR-017-sprint-02-import-addendum.md). Bounded original Swagger 2.0 JSON/YAML on macOS is implemented and verified in the [Sprint 2 exit](../testing/SPRINT-02-EXIT.md). See the [private S8-02 exception](ADR-016-017-sprint-08-admission.md); broader OpenAPI 3.x support and remote imports remain deferred. Linux and Windows isolation (#57/#58) remain general MVP prerequisites. Validator research #51 is complete with a restricted-scope adoption decision, not full dialect support.

D-03 and D-05: [ADR-017](ADR-017-config-ir-v1.md) defines configuration and normalized IR v1. The foundation loader, evidence-based presets and configuration revision/recovery foundation are implemented; the supported offline selection pipeline is verified. Broader migration, compatibility, mapping, transport and policy enforcement remain implementation gates.

D-06 and D-07: [ADR-018](ADR-018-codegen-sync-v1.md) defines generation and sync. The private planner, emitters and consumer integration are verified within the [Sprint 3 boundary](../testing/SPRINT-03-EXIT.md). Pinned replay, read-only diff, generated-file ownership, explicit authorization and shared recovery are verified in the [Sprint 4 offline synthetic scope](../testing/SPRINT-04-EXIT.md). Production approval authority, protected-base drift enforcement, and broader release verification remain open.

D-08/D-09/D-11: [ADR-019](ADR-019-http-query-security-v1.md) defines runtime design. The limited #64 Fetch runtime and #66/#67 validator and Query generation are delivered under their separate approvals and verified test/consumer boundaries. Connection-bound destination enforcement, auth adapter, CI trust root and broader security tests remain open.

D-02: [ADR-020](ADR-020-cli-studio-v1.md) defines CLI and Studio. The private CLI foundation is delivered. The [Sprint 5 Local Studio handoff](../planning/SPRINT-05-PROPOSAL.md) is inactive; production installation, Studio dependency adoption, packaging, local security and concurrency verification remain open.

D-12: [synthetic fixture plan](../testing/SYNTHETIC-FIXTURES.md) and [pilot targets](../testing/PILOT-MEASUREMENT.md) approved; real offline synthetic importer verification is complete within the Sprint 2 boundary. Authorized application pilot and measured results remain pending.
