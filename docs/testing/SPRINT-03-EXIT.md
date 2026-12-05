# Sprint 3 exit — Swagger to compiled generated consumers

**Result:** [Sprint 3 #55](https://github.com/1felek/frontspan/issues/55) delivered the private generation and runtime subset through [#68](https://github.com/1felek/frontspan/issues/68). This is bounded synthetic evidence, not a public release, application pilot, or approval to start Sprint 4.

## Verified deliveries

| Issue                                                | PR / squash on main                                            | Delivered slice                                                     |
| ---------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------- |
| [#60](https://github.com/1felek/frontspan/issues/60) | [#69](https://github.com/1felek/frontspan/pull/69) / `5926543` | Deterministic planner and in-memory finalizer                       |
| [#61](https://github.com/1felek/frontspan/issues/61) | [#73](https://github.com/1felek/frontspan/pull/73) / `2a1c133` | Selected TypeScript types and barrels                               |
| [#62](https://github.com/1felek/frontspan/issues/62) | [#72](https://github.com/1felek/frontspan/pull/72) / `aa43db3` | Independent fixtures and consumer oracles                           |
| [#63](https://github.com/1felek/frontspan/issues/63) | [#74](https://github.com/1felek/frontspan/pull/74) / `83f1117` | Early generated TypeScript consumer, independent of runtime helpers |
| [#64](https://github.com/1felek/frontspan/issues/64) | [#75](https://github.com/1felek/frontspan/pull/75) / `27d63c7` | Bounded, credential-free public-direct HTTPS over shared Fetch      |
| [#65](https://github.com/1felek/frontspan/issues/65) | [#76](https://github.com/1felek/frontspan/pull/76) / `0fc9ccf` | Admitted typed service binders                                      |
| [#66](https://github.com/1felek/frontspan/issues/66) | [#77](https://github.com/1felek/frontspan/pull/77) / `a8e3ea1` | Static, noncoercing Zod validators and mandatory service checks     |
| [#67](https://github.com/1felek/frontspan/issues/67) | [#79](https://github.com/1felek/frontspan/pull/79) / `0d520a9` | Scoped TanStack Query helpers with explicit invalidation only       |
| [#68](https://github.com/1felek/frontspan/issues/68) | [#78](https://github.com/1felek/frontspan/pull/78) / `3aeef17` | Real offline importer through compiled generated consumers          |

All nine issues are closed. The exact-head approvals for sensitive runtime/dependency slices remain in their PR and issue records; this report does not extend them. Zod `4.6.7` and TanStack React Query `5.108.4` and their approved graphs are pinned for the documented test/generated-consumer boundaries. The exit gate itself added tests and a new synthetic Swagger fixture pair without changing production source, public contracts, the original Sprint 2 corpus, the dependency graph, or CI.

[#78 closure evidence](https://github.com/1felek/frontspan/issues/68#issuecomment-7429689815): squash `3aeef17eec0e97cb0b45a63c7d24ede334f4abc3`; parent `0d520a997c7668f374cfd902030d695a5d5fa188`; tree `bca61cfe773037f2d3ddc76598be402fc1784e1b`, identical to reviewed head `8439627d694aee658a22025aa3358fbd76ee1eb7`. [Native CI](https://github.com/1felek/frontspan/actions/runs/47463592145) passed the workspace, both packed consumer jobs and their required Actions aggregate. [Independent Codex review](https://github.com/1felek/frontspan/pull/78#issuecomment-7429643495) completed with no findings on that head; no unresolved threads. A separate non-author re-review confirmed both repairs to the previous candidate: the two compared artifact sets are exactly the ones executed, and input and result validator overrides are tested independently.

## Coverage matrix

| Evidence                                                                    | Observed on each macOS Node pin                                                                                                                                                                                                                                                                                                                                                                                                                        | Boundary                                                                                                                                                                                                       |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Preserved [Sprint 2 Swagger](../../fixtures/contracts/catalog-order/)       | Original JSON, original YAML and semantically reordered JSON. Actual offline importer, selected IR, planner, type emitter and finalizer; each row generated and executed twice after strict TypeScript compilation. Final artifact bytes and digests match across the encodings and reorder. Both selected domains, shared recursive models, type-only imports and omission of the audit operation/model are checked against independent expectations. | Types only. The declared GET success header `X-Trace` and inherited POST `CatalogKey` security are preserved and each blocks service generation.                                                               |
| Separate [public-direct Swagger](../../fixtures/contracts/sprint-3-direct/) | Original JSON and YAML; the same real importer and actual types, services, static schemas and Query helper generation. Eight artifacts per format; the two compared artifact sets are compiled and executed for each format. The generated binders cover GET with path/scalar query input and JSON `200`, JSON POST with `201`, and POST with a JSON request and a bodyless `204` response.                                                            | Fixed fixture routes only. Explicit Swagger root and absent security are checked; a separate fixture-only authority supplies the tested admission. Swagger itself never authorizes a destination or a request. |
| Importer terminal controls                                                  | Invalid config, unauthorized root, invalid original document, symbol collision, unsupported type-emitter response, and the preserved service refusals. The matrix checks terminal diagnostics and no consumer staging; missing eligible admissions yield no artifact value.                                                                                                                                                                            | Linux native CI checks unavailable-worker refusal without staging. Positive importer evidence is macOS only.                                                                                                   |
| Independent synthetic selected IR (#63)                                     | 6 cases: minimal and recursive compiled/run consumers, and four negative no-stage cases.                                                                                                                                                                                                                                                                                                                                                               | Not importer or runtime evidence.                                                                                                                                                                              |
| Separate synthetic service, Zod and Query runtime                           | 83 tests with networking denied, including actual generated services/schemas/helpers, explicit success-only scoped invalidation, Query lifecycle and cache isolation.                                                                                                                                                                                                                                                                                  | Not importer evidence.                                                                                                                                                                                         |
| Separate shared HTTP                                                        | 60 tests with networking denied, including strict compiled consumer, bounds, transport rejection and cancellation.                                                                                                                                                                                                                                                                                                                                     | Injected/synthetic traffic only; no live upstream or network authorization claim.                                                                                                                              |

The [real-import driver](../../packages/codegen/test/integration/swagger-consumer.test.mjs) launches the [OpenAPI-side test bridge](../../packages/openapi/test/integration/codegen-bridge.test.mjs) in fresh processes. Only serialized selected IR and validated `generatedRoot`, or reduced diagnostics, cross the bounded temporary handoff. Authored fixture paths, byte hashes and mtimes stay unchanged. The production validator worker uses its reviewed sandbox; compiled consumers are separately sandboxed against networking and writes. The parent run is not an OS network-denial or syscall audit of the importer.

The [eligible consumer](../../packages/codegen/test/integration/eligible-swagger.consumer.ts.txt) verifies grouped input, URL/JSON serialization, omitted credentials, fixed request controls, no fallback to global Fetch, noncoercing mandatory validation before dispatch and after a JSON response, bodyless `204` handling, cancellation reaching Fetch, and redacted HTTP/network errors. It runs generated keys/options and mutation helpers using a real `QueryClient` with injected Fetch: stable key ordering, no retry, cancellation and no inferred invalidation on success or failure. Core's authored v1 schema accepts `query.kind`, not `invalidates`; the fixture IR is not overlaid. Explicit invalidation belongs to the separate synthetic matrix. Generated hooks typecheck; no hooks are mounted or invoked.

## Execution record

macOS; Node `24.22.3` and `26.13.1`, TypeScript `6.0.3`, Vitest `5.1.2`. Workspace contributor pin: Node `26.13.1` and pnpm `11.29.0`. Commands below use the installed pinned versions.

```sh
# From packages/codegen; run once per Node pin.
CI=true NODE_DISABLE_COMPILE_CACHE=1 FRONTSPAN_S3_REQUIRE_IMPORTER=1 \
  node ../../node_modules/vitest/vitest.mjs run --no-cache test/integration
CI=true NODE_DISABLE_COMPILE_CACHE=1 \
  sandbox-exec -p '(version 1) (allow default) (deny network*)' \
  node ../../node_modules/vitest/vitest.mjs run --no-cache test/services test/schemas test/query

# From packages/http; run once per Node pin.
CI=true NODE_DISABLE_COMPILE_CACHE=1 \
  sandbox-exec -p '(version 1) (allow default) (deny network*)' \
  node ../../node_modules/vitest/vitest.mjs run --no-cache

# From the root on the workspace pin.
pnpm lint
pnpm format:check
pnpm exec prettier --check 'fixtures/contracts/sprint-3-direct/*'
pnpm exec prettier --check --parser typescript packages/codegen/test/integration/eligible-swagger.consumer.ts.txt
pnpm typecheck
pnpm build
CI=true NODE_DISABLE_COMPILE_CACHE=1 FRONTSPAN_S3_REQUIRE_IMPORTER=1 \
  TURBO_FORCE=true TURBO_CONCURRENCY=1 pnpm test
git diff --check
```

All listed checks passed. Focused totals per pin were **7/7** (six #63 controls plus one grouped real-importer matrix with five positive fixture rows), **83/83** (separate synthetic runtime) and **60/60** (HTTP). The uncached workspace test completed all six tasks. Codegen passed 226 tests; OpenAPI passed 289 with three expected skips (two host-denial tests on macOS and the bridge entrypoint when not driven by Codegen). The parallel uncached attempt timed out in the unchanged Sprint 2 OpenAPI authorization/reference case; the serial uncached run passed without relaxing the test. For positive replay, do not put the parent importer command under an outer `sandbox-exec`: it can prevent the reviewed worker from launching. `FRONTSPAN_S3_REQUIRE_IMPORTER=1` makes that fallback a failure on replay.

## Remaining boundaries

- The importer remains original Swagger 2.0 JSON/YAML on macOS with the reviewed sandbox only. OpenAPI 3.x, remote imports and unreviewed hosts are unsupported; [Linux #57](https://github.com/1felek/frontspan/issues/57) and [Windows #58](https://github.com/1felek/frontspan/issues/58) remain open general MVP availability prerequisites. See the preserved [Sprint 2 exit](SPRINT-02-EXIT.md).
- The [shared runtime](../../packages/http/README.md) has fixed limits and a credential-free, identity-mapped public-direct subset. It does not permit arbitrary headers or `RequestInit`, auth/proxy, pagination, mapping, binary handling, or arbitrary execution. Origin syntax does not authorize a destination. No browser, mounted React hook, Next.js, live-service or production compatibility is certified.
- This is private in-memory generation and test-only staging, not on-disk ownership, sync/apply, production CLI integration or a release. The [Sprint 4 proposal](../planning/SPRINT-04-PROPOSAL.md) remains inactive pending explicit approval.
