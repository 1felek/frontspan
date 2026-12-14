# Private codegen workspace package

`@frontspan/codegen` is an internal ESM workspace package, not a released generator or public CLI API. Its only package export is the Node ESM entry `@frontspan/codegen/sync-read`. See the [Sprint 3 exit](../../docs/testing/SPRINT-03-EXIT.md) and [Codegen v1](../../docs/specifications/CODEGEN-V1.md).

## Delivered foundation

The planner and in-memory artifact finalizer were delivered in [#60 / PR #69](https://github.com/1felek/frontspan/pull/69). The internal handoff in `src/internal/contracts.ts` consumes selected `ContractIR` and validated `generatedRoot`, not raw Swagger or the entire source catalog.

- `src/plan/` allocates deterministic paths, symbols, owners and dependencies, including the reachable model closure and coherent recursive/shared placement. It rejects collisions and unsupported planning inputs before rendering.
- `src/artifacts/` finalizes matching text drafts as normalized artifacts with SHA-256 content digests. Missing, unexpected or conflicting drafts fail without partial results.
- Planning and finalization do not read or write application files, certify on-disk ownership, create a lockfile or perform sync/apply.

## Delivered emitters and runtime integration

Type and barrel emitters (#61), independently authored fixtures (#62) and compiled-consumer verification (#63) precede the typed binders over shared Fetch (#64/#65), static Zod schemas (#66) and scoped TanStack Query helpers (#67). The admitted service subset is credential-free public-direct HTTPS with mandatory validation; unsupported semantics do not generate a service. No production installation, public codegen export or generated-file apply path is provided.

## Offline Sync read entry

`checkOfflineSync` takes an explicit root, trusted Core effective-config options and a baseline capture. `previewOfflineSync` also takes an independent candidate capture. Both require already-provisioned exact lock/snapshot bytes and replay settings; neither fetches contracts, provisions evidence, nor creates transaction state. Check does not request the candidate. Preview returns the redacted changes and impact and exact plan digest, not a plan or permission to apply. Results are for trusted Node callers, not browser DTOs. Apply and recovery remain workspace internals and are not part of the tarball.

## Contributor checks

After a frozen workspace install, use the pinned contributor toolchain:

```sh
pnpm exec turbo run typecheck build test --filter=@frontspan/codegen
```

Run the root lint and formatting checks as well. Synthetic IR planning does not require a working importer on the host. The #68 real integration matrix uses the verified Swagger 2.0/macOS importer and preserves independent expectations. See the exit report for separate replay commands and coverage. QueryClient checks and hook typechecking do not establish mounted-hook or Next.js/browser compatibility.
