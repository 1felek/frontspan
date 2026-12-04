# Sprint 2 exit — offline import through selected IR (#49)

**Support boundary:** the verified internal importer accepts original **Swagger 2.0 JSON/YAML on macOS with the reviewed `sandbox-exec` profile only**. OpenAPI 3.0, 3.1 and 3.2 are explicitly unsupported at production import (`OAS_UNSUPPORTED_DIALECT` on a capable host); there is no fallback, upgrade or downgrade. Superset version-aware IR, pure normalizer coverage and historical fixtures do not enable those dialects. A host without the reviewed sandbox fails before source access (`OAS_VALIDATOR_UNAVAILABLE`). [Linux #57](https://github.com/1felek/frontspan/issues/57) and [Windows #58](https://github.com/1felek/frontspan/issues/58) validator execution support are separate prerequisites for **general MVP availability**, not part of this macOS evidence gate.

This is synthetic evidence for the internal development-plane pipeline, not an npm release, CLI, proxy integration, runtime policy guarantee, or exhaustive dialect certification. No new architecture, dependency, validator research or production entry point is part of #49.

## Verified upstream deliveries

| Stage          | PR / squash on main                                                                             | Scope                                                                        |
| -------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| #45            | [#50](https://github.com/1felek/frontspan/pull/50) / `f187e495febb290038e1e77f8ebfb19021dd4176` | Private handoff, core IR and strict JSON, parser evidence                    |
| #46 foundation | [#52](https://github.com/1felek/frontspan/pull/52) / `30c4d05d0b400baa97ce1d4ea37a52164dcc52f5` | Bounded local decoding and resolution                                        |
| #47            | [#53](https://github.com/1felek/frontspan/pull/53) / `f9c5051725c679790f0b27ca67666263798158a5` | Pure source normalization and tuple-scoped findings                          |
| #48            | [#54](https://github.com/1felek/frontspan/pull/54) / `3bf113ff880bc188710a9f6713ba4e263b216ec8` | Pure selection and independently specified synthetic corpus                  |
| #46 production | [#56](https://github.com/1felek/frontspan/pull/56) / `4be6ad3dd079ad9acd007490627e3dbef0ad6850` | Mandatory original-version structural validator and reviewed macOS isolation |

Scope and exact validator pins: [ADR-017 addendum](../decisions/ADR-017-sprint-02-import-addendum.md), [#51 decision](https://github.com/1felek/frontspan/issues/51#issuecomment-7392690131). The official Swagger 2.0 schema revision is `2017-08-27` (SHA-256 `b36871c8016292c5e66dd3b203e69aeff98bfef97e0b3c67c1909036095586a5`). The lock uses `@hyperjump/json-schema@1.18.1`, explicit peer `@hyperjump/browser@1.6.0` and the exact [approved 12-package graph](https://github.com/1felek/frontspan/issues/51#issuecomment-7380247268); YAML uses `js-yaml@5.5.0` → `argparse@3.0.4`. Further Sprint 2 validator research is closed in scope, not implied by this support report.

## Production-path evidence

The [integration test](../../packages/openapi/test/integration/offline.test.mjs) authors synthetic config in temporary directories, loads authored and effective config through the existing Core APIs, matches the configured source against an independently granted local file, then runs the merged validator/resolver, normalizer and selector. Only test harness composition is new. The [golden assertion](../../packages/openapi/test/integration/catalog-golden.ts) consumes C’s [pinned named expectations](../../fixtures/expected/ir/catalog-order.selection.json) without editing them. The real config uses the valid slug `catalog.get-item` for the pure golden’s `catalog.getItem`; all other names, response and dependency expectations are checked unchanged.

- Both supported encodings were run twice per runtime. Repeat results and diagnostics were byte-identical within an encoding. Across encodings, captured raw provenance had different SHA-256 digests, while decoded data, symbolic graph, catalog and selected IR matched. The full source catalog has the exact two selected operation identities plus `GET /internal/audit`, 27 schema nodes and 11 symbolic edges; selection omits audit and its model. The result also compares effective policy and the operation findings sidecar, and each selected endpoint’s policy ID matches its validated fixture row. The independent replay runs the positive control in two fresh processes and temporary project roots; the SHA-256 of the complete compared result matched on both Node pins: `c00440d6e1a5e96c6de97905659be973a5416d912f4b027d48e34828fb011547`. The response media, headers, parameters, inherited security and required request body match the golden. The five named dependency paths include self and mutual recursion represented by finite IDs.
- Terminal negative cases cover invalid config, mismatched source authority, invalid original Swagger structure, ungranted and missing refs, ambiguous route normalization, absent authored operation and selected multipart semantics flagged as unsupported. Each failure repeats with the same diagnostic, no usable partial value, and no absolute fixture path in the result. Original OpenAPI 3.0 and 3.1 JSON/YAML and the 3.2 JSON fixture reject without upgrade.
- File paths, hashes and modification times of the synthetic tree were unchanged by each import; no fetch call was observed. The production validator child itself ran with OS network/write denial and Node read restrictions. An additional parent `sandbox-exec` network-only run prevented the nested worker profile on the review host and verified the fail-closed branch only; it did **not** verify positive imports. The real positive test runs had no outer sandbox. This is not an OS restriction claim for the Core/resolver parent or a syscall trace.

## Execution record

Workspace: Node `26.13.1`, pnpm `11.29.0`, TypeScript `6.0.3`, Vitest `5.1.2`. Use the installed version-pinned Node binaries and run the following. No install or CI configuration additions are part of this gate.

```sh
# From the worktree root with Node 26.13.1 on PATH.
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm lint
pnpm format:check
pnpm typecheck
pnpm test
pnpm build

# From packages/openapi on macOS; run once with Node 24.22.3 and again on 26.13.1.
node ../../node_modules/vitest/vitest.mjs run --no-cache test/integration/offline.test.mjs

# From worktree root on macOS with each of the two Node binaries.
node packages/openapi/test/integration/replay.mjs

# From worktree root with each Node on PATH.
node scripts/smoke-consumer.mjs
```

Mac integration: 13 passed / 1 host-denial test skipped on each of Node `24.22.3` and `26.13.1`; the additional outer-sandbox run executed 3 denial/config cases, skipped 11 positive-profile-dependent cases. Linux workspace CI is expected to run the fail-closed and config cases and skip macOS-worker positives, not certify Linux import execution. See the review PR/issue for actual candidate CI, independent review and final merge evidence. Upstream #56 verified actual host/worker resource limits separately from synthetic subprocess faults; #49 does not claim the Swagger payloads exhausted timeout or memory.

## Remaining scope and Sprint 3

Resolver ceilings remain 1 MiB/document, 8 MiB aggregate, 32 documents, depth 64, 100,000 total value nodes, 10,000 reference edges, 64 non-schema hops, 256 maximum diagnostics and the documented pointer work bound. Worker settings and trusted stable local filesystem assumptions are in the [importer README](../../packages/openapi/README.md). Unsupported transport/projection/serialization remains diagnostic and fail-closed for selected operations. No claim of arbitrary embedded schemas, arbitrary external refs, hostile filesystem race resistance or general CPU/RSS containment.

[Sprint 3 proposal #55](https://github.com/1felek/frontspan/issues/55) is presented for maintainer approval after the #49 gate is verified on main. No Sprint 3 work is active; Linux and Windows support remain separate availability prerequisites.
