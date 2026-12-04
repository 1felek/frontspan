# Private codegen workspace package

`@frontspan/codegen` is an internal ESM workspace package, not a released generator or public CLI API. It depends on Core's type-only contracts and has no public exports. See the [active Sprint 3 plan](../../docs/planning/SPRINT-03.md) and [Codegen v1](../../docs/specifications/CODEGEN-V1.md).

## Delivered foundation

The planner and in-memory artifact finalizer were delivered in [#60 / PR #69](https://github.com/1felek/frontspan/pull/69). The internal handoff in `src/internal/contracts.ts` consumes selected `ContractIR` and validated `generatedRoot`, not raw Swagger or the entire source catalog.

- `src/plan/` allocates deterministic paths, symbols, owners and dependencies, including the reachable model closure and coherent recursive/shared placement. It rejects collisions and unsupported planning inputs before rendering.
- `src/artifacts/` finalizes matching text drafts as normalized artifacts with SHA-256 content digests. Missing, unexpected or conflicting drafts fail without partial results.
- Planning and finalization do not read or write application files, certify on-disk ownership, create a lockfile or perform sync/apply.

## Active work

Type/barrel emitters (#61), independent expectations (#62) and actual compiled-consumer verification (#63) are separate deliveries. Native Fetch (#64/#65), Zod (#66) and TanStack Query (#67) have limited approved contracts or dependency boundaries; they are not delivered runtime capabilities at the documented snapshot. No production installation or generated-file apply path is provided.

## Contributor checks

After a frozen workspace install, use the pinned contributor toolchain:

```sh
pnpm exec turbo run typecheck build test --filter=@frontspan/codegen
```

Run the root lint and formatting checks as well. Synthetic IR planning does not require a working importer on the host. The real Sprint 3 integration exit must use the verified Swagger 2.0/macOS importer and independently specified consumer expectations. Report actual checks, not assumed Next.js or browser compatibility.
