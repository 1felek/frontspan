# Frontspan

Configuration-first frontend development toolkit for Next.js.

Frontspan aims to help frontend teams integrate existing APIs with Git-tracked configuration and project-owned TypeScript code. The intended workflow is to import a contract, explicitly select operations, generate typed clients and helpers, and review contract changes without replacing backend systems or adopting a hosted control plane.

**Status: pre-release — Sprint 3 (code generation).** Foundation and offline import milestones are complete within their verified boundaries. Packages remain private and unpublished; there is no supported public installation or production-ready MVP yet. See the [active sprint](docs/planning/SPRINT-03.md) for the dated implementation snapshot and live issue links.

## Current implementation

- [Core](packages/core/README.md): strict authored and effective configuration, pinned preset evidence, neutral IR contracts, and revision-bound configuration edits and recovery.
- [CLI](packages/cli/README.md): local help, version, validate, doctor, and preview-first init/create/add foundations. Production installation and a release artifact inventory are not available.
- [Offline import](packages/openapi/README.md): original Swagger 2.0 JSON/YAML validation, bounded local reference resolution, normalized operation catalog, explicit selection and recursive model closure. The [Sprint 2 exit](docs/testing/SPRINT-02-EXIT.md) records the verified production path.
- [Code generation](packages/codegen/README.md): private deterministic artifact planner and in-memory finalizer. TypeScript emitters and the generated-consumer gate are active Sprint 3 work, not released functionality.

## Verified support and limits

The internal importer supports original Swagger 2.0 JSON/YAML on macOS with the reviewed `sandbox-exec` profile, verified on Node 24.22.3 and 26.13.1. OpenAPI 3.0, 3.1 and 3.2 are rejected on a capable host; there is no conversion fallback or remote import. Hosts without the reviewed profile fail closed before source access. [Linux #57](https://github.com/1felek/frontspan/issues/57) and [Windows #58](https://github.com/1felek/frontspan/issues/58) are general MVP availability prerequisites. Passing workspace CI is not positive importer execution on those hosts.

## Planned capabilities

- Deterministic selected TypeScript types, typed Fetch services, Zod validation, and TanStack Query helpers (Sprint 3).
- Contract snapshots, controlled synchronization and breaking-change review (Sprint 4).
- Local Studio and CLI editing the same Git-tracked configuration, with endpoint testing (Sprint 5).
- Basic Next.js proxy and existing authentication integration, followed by an authorized pilot (Sprint 6).

Composite BFF execution, managed authentication, permissions, forms, tables, observability and managed collections remain later-stage capabilities. See the [roadmap](docs/planning/ROADMAP.md) and [release scope](docs/product/SCOPE.md). Planning is not a compatibility or release claim.

## Contributor checks

Use the exact Node version in [`.nvmrc`](.nvmrc) and the pnpm version in [`package.json`](package.json). The root manifest pins the TypeScript, Turborepo, lint, formatter and unit test tools; [`pnpm-lock.yaml`](pnpm-lock.yaml) records their resolved dependency graph.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm lint
pnpm format:check
pnpm typecheck
pnpm test
pnpm build
```

After building, run `node scripts/smoke-consumer.mjs` on Node 24.22.3 and 26.13.1 for the packed Core and CLI offline npm/pnpm consumer checks. These do not certify registry provenance, a Next.js/React application, or a generated-code matrix. Positive importer integration requires the reviewed macOS profile; see the Sprint 2 exit report for commands and expected skips. Changesets and Playwright remain deferred until release and application fixtures exist.

## Project documentation

- [Active Sprint 3 and delivery status](docs/planning/SPRINT-03.md)
- [Roadmap](docs/planning/ROADMAP.md)
- [Product requirements](docs/product/PRD.md)
- [Scope and acceptance criteria](docs/product/SCOPE.md)
- [Architecture](docs/architecture/ARCHITECTURE.md)
- [Decision register](docs/decisions/README.md) and [open decisions](docs/decisions/OPEN-DECISIONS.md)
- [Sprint 0](docs/planning/SPRINT-00.md), [Sprint 1](docs/planning/SPRINT-01.md), and [Sprint 2 exit](docs/testing/SPRINT-02-EXIT.md)
- [Agent instructions](AGENTS.md) and [Contributing](CONTRIBUTING.md)

## License

Apache License 2.0. See [LICENSE](LICENSE).
