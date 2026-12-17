# Frontspan

Configuration-first frontend development toolkit for Next.js.

Frontspan aims to help frontend teams integrate existing APIs with Git-tracked configuration and project-owned TypeScript code. The intended workflow is to import a contract, explicitly select operations, generate typed clients and helpers, and review contract changes without replacing backend systems or adopting a hosted control plane.

**Status: pre-release — Sprint 4 complete within its verified scope.** Packages remain private and unpublished; there is no supported public installation or production-ready MVP. See the [Sprint 4 exit report](docs/testing/SPRINT-04-EXIT.md) for acceptance evidence and limits. [Sprint 5 Local Studio](docs/planning/SPRINT-05-PROPOSAL.md) is proposed, not active.

## Current implementation

- [Core](packages/core/README.md): strict authored and effective configuration, pinned preset evidence, neutral IR contracts, and revision-bound configuration edits and recovery.
- [CLI](packages/cli/README.md): local help, version, validate, doctor, and preview-first init/create/add foundations. Production installation and a release artifact inventory are not available.
- [Offline import](packages/openapi/README.md): original Swagger 2.0 JSON/YAML validation, bounded local reference resolution, normalized operation catalog, explicit selection and recursive model closure. The [Sprint 2 exit](docs/testing/SPRINT-02-EXIT.md) records the verified production path.
- [Code generation](packages/codegen/README.md): private deterministic planning and in-memory generation of selected TypeScript types, typed service binders, static Zod validators and scoped TanStack Query helpers.
- [Offline Sync](packages/codegen/src/sync/README.md): private exact snapshot replay, redacted diff, ownership preflight and Core-owned recoverable apply. No production approval source or public Sync command is installed.
- [Shared Fetch](packages/http/README.md): private, bounded public-direct HTTPS runtime with mandatory validation for admitted operations; no proxy, credentials or arbitrary request overrides.

## Verified support and limits

The internal importer supports original Swagger 2.0 JSON/YAML on macOS with the reviewed `sandbox-exec` profile, verified on Node 24.22.3 and 26.13.1. OpenAPI 3.0, 3.1 and 3.2 are rejected on a capable host; there is no conversion fallback or remote import. Hosts without the reviewed profile fail closed before source access. [Linux #57](https://github.com/1felek/frontspan/issues/57) and [Windows #58](https://github.com/1felek/frontspan/issues/58) are general MVP availability prerequisites. Passing workspace CI is not positive importer execution on those hosts.

## Planned capabilities

- Read-only Local Studio with shared config inspection and offline Sync preview/check; bounded config editing is separately scoped ([Sprint 5 proposal](docs/planning/SPRINT-05-PROPOSAL.md)).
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

After building, run `node scripts/smoke-consumer.mjs` on Node 24.22.3 and 26.13.1 for the packed Core and CLI offline npm/pnpm consumer checks. See the [Sprint 6 package verification](docs/testing/SPRINT-06-PACKAGES.md) for the supported local producer commands, artifact hashes and limits. These checks do not certify registry provenance, a Next.js/React application, or a generated-code matrix. The separate [Sprint 3 generated-consumer matrix](docs/testing/SPRINT-03-EXIT.md) requires the reviewed macOS profile for positive real-import execution. It does not certify mounted React hooks. Changesets and Playwright remain deferred until release and application fixtures exist.

## Project documentation

- [Sprint 3 delivery](docs/planning/SPRINT-03.md) and [exit verification](docs/testing/SPRINT-03-EXIT.md)
- [Sprint 4 approved scope](docs/planning/SPRINT-04-PROPOSAL.md) and [exit verification](docs/testing/SPRINT-04-EXIT.md)
- [Sprint 5 Local Studio proposal (pending approval)](docs/planning/SPRINT-05-PROPOSAL.md)
- [Roadmap](docs/planning/ROADMAP.md)
- [Product requirements](docs/product/PRD.md)
- [Scope and acceptance criteria](docs/product/SCOPE.md)
- [Architecture](docs/architecture/ARCHITECTURE.md)
- [Decision register](docs/decisions/README.md) and [open decisions](docs/decisions/OPEN-DECISIONS.md)
- [Sprint 0](docs/planning/SPRINT-00.md), [Sprint 1](docs/planning/SPRINT-01.md), and [Sprint 2 exit](docs/testing/SPRINT-02-EXIT.md)
- [Agent instructions](AGENTS.md) and [Contributing](CONTRIBUTING.md)

## License

Apache License 2.0. See [LICENSE](LICENSE).
