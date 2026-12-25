# ADR-017 addendum — Sprint 2 offline importer boundary

Status: design, bounded YAML decoding, and Swagger 2.0-only initial MVP validator pins approved; sensitive implementation heads still require separate approval. Supplements [ADR-016](ADR-016-openapi-codegen.md) and [ADR-017](ADR-017-config-ir-v1.md). [Design decision](https://github.com/1felek/frontspan/issues/45#issuecomment-7343524086), [production YAML decision](https://github.com/1felek/frontspan/issues/45#issuecomment-7352181972), and [resolver scope](https://github.com/1felek/frontspan/issues/46).

## Parser evaluation and original identity

The approved isolated evaluation pinned `@scalar/openapi-validator@0.1.29`, `js-yaml@5.5.0`, `@scalar/openapi-parser@0.29.31` and `@apidevtools/swagger-parser@13.1.0`. The only production pin approved from this evaluation is `js-yaml@5.5.0` with `argparse@3.0.4`, **for bounded YAML decoding only**. Use `CORE_SCHEMA.withTags(realMapTag)` and bounded conversion that rejects non-string keys before coercion; keep the evaluated alias, merge, depth, duplicate-key and finite-JSON checks. Production implementation and the actual workspace lock change remain separate from this evidence PR. Do not use Scalar or Swagger Parser as the production structural validator, add an implicit parser fallback, or treat candidate evaluation as adoption.

Retain the original version and symbolic reference provenance; do not synthesize missing fields, upgrade, downgrade, or fall back. The [maintainer decision](https://github.com/1felek/frontspan/issues/51#issuecomment-7392690131) supersedes the broader initial production dialect scope in ADR-016: **Swagger 2.0 only for the initial MVP importer.** OpenAPI 3.0, 3.1 and 3.2 are rejected with `OAS_UNSUPPORTED_DIALECT`. Existing version-aware types, normalizer capabilities and synthetic fixtures remain intact; they do not enable 3.x imports.

Production structural validation pins `@hyperjump/json-schema@1.18.1`, explicit required peer `@hyperjump/browser@1.6.0` and the [exact 12-package #51 graph](https://github.com/1felek/frontspan/issues/51#issuecomment-7380247268). Use the [unchanged official Swagger 2.0 document schema, revision 2017-08-27](https://spec.openapis.org/oas/2.0/schema/2017-08-27) (SHA-256 `b36871c8016292c5e66dd3b203e69aeff98bfef97e0b3c67c1909036095586a5`), Draft 4 meta-validation and format assertions, then the existing typed bounded resolver. The schema treats `$ref` as string data; syntax, target and local authorization are required separate resolver checks. No production 3.x or full pipeline support is inferred. Further Sprint 2 validator research is stopped.

Reject duplicate `operationId` annotations at import. An annotation, when present, is metadata; the operation identity stays `JSON.stringify([resourceId, uppercaseMethod, exactSourcePath])`. Duplicate checks do not substitute annotation or declaration origin for operation identity. Reuse the existing strict JSON reader and its redacted errors via the minimal Node ESM-only `@frontspan/core/strict-json` subpath. No copy, private deep import, browser fallback, or parser library's implicit JSON fallback.

The [Sprint 6 validator amendment](ADR-017-sprint-06-validator-amendment.md) landed in #119 and replaces the structural validator pin and associated artifacts described above with `jsonschema@1.5.0`. The other decisions here still apply.

## Shared types and diagnostic handoff

Core owns the accepted [IR v1](../specifications/IR-V1.md) contract and exports its types only from its root. The private `@frontspan/openapi` workspace package depends on core and has no public entry point. Existing workspace lint, typecheck, test, and build cover its code; the isolated candidate experiment is not an install step in CI.

`ResolvedInput` passes finite readonly JSON with logical document IDs, raw-byte digests and canonical reference edges. A reference edge starts at the pointer of the reference **value** and ends at the target node, not an inlined copy. For operation-scoped deferred semantics, `normalize` returns a private `operationFindings` sidecar alongside the catalog, with `{ operationId, diagnostic }` entries. Here `operationId` is the exact canonical tuple ID, not the upstream annotation. `select` must receive the sidecar, even when empty. If a selected operation has a finding, selection fails without partial output; an unrelated alias with the same physical `Origin` does not inherit it. Do not add fields to the public IR, `SourceOperation` or `Diagnostic`. Schema findings still follow the selected schema closure.

## Resolver trust boundary and initial ceilings (#46)

Only a trusted caller authorizes the root file and explicit local reference roots. Default deny external references. Validate reference syntax, pointers, containment and target types; no network, implicit search, remote root/dialect, or parser-owned I/O. The caller must provide trusted, stable local directories for resolution. Document symlink and filesystem limitations; containment checks are not hostile filesystem race protection. Reject invalid non-schema chains; represent schema recursion as finite edges.

| Limit per resource                | Hard ceiling |
| --------------------------------- | -----------: |
| Raw bytes per document            |        1 MiB |
| Aggregate raw bytes               |        8 MiB |
| Distinct documents including root |           32 |
| Parsed nesting depth              |           64 |
| Parsed JSON value nodes total     |      100,000 |
| Reference edges                   |       10,000 |
| Non-schema reference hops         |           64 |
| Returned diagnostics              |          256 |

Fail closed on limit violations. A diagnostic cap never turns errors into success. Use bounded, isolated exhaustion tests to verify behavior rather than treating the limits as a general CPU or heap guarantee. #46 implementation follows the reviewed and verified #45 delivery and the separate production-parser decision. Native CI, independent head-bound review, and explicit maintainer approval tied to sensitive implementation heads still apply.
