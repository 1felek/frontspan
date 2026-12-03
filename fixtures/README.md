# Sprint 2 synthetic OpenAPI corpus

[Manifest](sprint-2-manifest.json) · [Original fixture inventory](../docs/testing/SYNTHETIC-FIXTURES.md)

- `contracts/catalog-order/` contains the same small contract subset in three dialects and two encodings. Compare meaning across dialects, **not** document IDs, source versions, raw-byte digests, or dialect-specific pointers. Within a dialect each JSON/YAML pair represents the same source data.
- `contracts/edge-cases/` isolates directionality, composition, status ranges, multiple media, Swagger form/binary behavior, unsupported semantics and reference boundaries. The forbidden reference is inert fixture data and must not be fetched. The local reference fixture opts in only when the test explicitly supplies an approved local root. `path-item-alias` expects two operations to share a declaration Origin, but only the alias with deferred reference siblings to be blocked.
- `expected/ir/` asserts selected semantic facts, not adapter-dependent inline node layouts. Assert all inline roots and transitive edges separately, and keep exact version and provenance when comparing real IR. `expected/diagnostics/` declares failure expectations without depending on prose or tool-specific exceptions.
- `packages/openapi/test/select/` uses independent, handmade catalog data; it must not parse any file under `contracts/`. To compare parser/resolver/normalizer outcomes with this corpus, use the real merged stages in #49. These files and pure tests do not certify dialect support, validator semantics, resource limits, symlink confinement, or remote access.

Paths in the manifest are relative to `fixtures/`. Update expectations deliberately when the approved behavior changes, not as a byproduct of running a stage.
