# Frontspan

Configuration-first frontend development toolkit for Next.js.

Frontspan aims to help frontend teams integrate existing APIs with Git-tracked configuration and project-owned TypeScript code. The intended workflow is to import a contract, explicitly select operations, generate typed clients and helpers, and review contract changes without replacing backend systems or adopting a hosted control plane.

**Status: pre-release.** Packages are private and unpublished; there is no supported public installation or production-ready MVP.

- **Sprint 6 (reduced scope):** private types-only adoption in an existing Next.js app is implemented and verified on macOS. The [exit record](docs/testing/SPRINT-06-EXIT.md) lists evidence and limits; [#110](https://github.com/1felek/frontspan/issues/110) tracks formal closure.
- **[Sprint 7 — Verified Runtime Engineering Foundations](docs/testing/SPRINT-07-EXIT.md):** immutable replay, restricted package verification and synthetic transaction/recovery mechanics accepted. [Reduced exit approved at `bb67b79`](https://github.com/1felek/frontspan/issues/125#issuecomment-8106196672). No installed runtime delivery, admission or successful browser request.
- **[Sprint 8](docs/planning/SPRINT-08.md):** S8-01–09 accepted; [private exit approved](docs/testing/SPRINT-08-EXIT.md). The private macOS workspace verifies original OpenAPI 3.0.0–3.0.4 through TypeScript consumer compilation and bounded offline replay. This is not an installed OpenAPI feature.

## What works today

On macOS, a developer with access to this repository can build a private CLI archive, install it in an existing npm-based Next.js App Router app, and generate TypeScript types for **one** selected operation from a local Swagger 2.0 file. The CLI shows a plan, writes only after consent at a terminal, records ownership in a lock file, and can check or recover its own output. The app then builds with the generated types.

It does not call an API, update an earlier generation, or generate services, validators or query helpers through the CLI. Start with the [adoption guide](docs/testing/SPRINT-06-ADOPTION.md).

## Current implementation

- [Core](packages/core/README.md): strict authored and effective configuration, pinned preset evidence, neutral IR contracts, and revision-bound configuration edits and recovery.
- [CLI](packages/cli/README.md): local help, version, validate, doctor, and preview-first init/create/add foundations. Production installation and a release artifact inventory are not available. The separate private [standalone build](scripts/first-generation-local/README.md) adds `generate`; the workspace CLI does not have that command.
- [Offline import](packages/openapi/README.md): original Swagger 2.0 JSON/YAML validation, bounded local reference resolution, normalized operation catalog, explicit selection and recursive model closure. The [Sprint 2 exit](docs/testing/SPRINT-02-EXIT.md) records the verified production path.
- [Code generation](packages/codegen/README.md): private deterministic planning and in-memory generation of selected TypeScript types, typed service binders, static Zod validators and scoped TanStack Query helpers. Only types and their barrels are available through the standalone `generate` command.
- [Offline Sync](packages/codegen/src/sync/README.md): private exact snapshot replay, redacted diff, ownership preflight and Core-owned recoverable apply. No production approval source or public Sync command is installed.
- [Shared Fetch](packages/http/README.md): private, bounded public-direct HTTPS runtime with mandatory validation for admitted operations; no proxy, credentials or arbitrary request overrides.

## Verified support and limits

The existing Swagger importer supports original Swagger 2.0 JSON/YAML on macOS with the reviewed `sandbox-exec` profile, verified on Node 24.22.3 and 26.13.1. That path still rejects OpenAPI 3.0, 3.1 and 3.2; there is no conversion fallback or remote import. Hosts without the reviewed profile fail closed before source access. [Linux #57](https://github.com/1felek/frontspan/issues/57) and [Windows #58](https://github.com/1felek/frontspan/issues/58) are general MVP availability prerequisites. Passing workspace CI is not positive importer execution on those hosts.

The separate [private OpenAPI profile](docs/testing/SPRINT-08-EXIT.md) does not add public or CLI support. **OpenAPI 3.1.x remains required follow-on MVP work**; 3.2 is rejected.

## Planned capabilities

- [R1](docs/planning/SPRINT-07.md): separately gated installed service and validator delivery, admission, production Next.js browser integration and independent adoption.
- Import on [Linux](https://github.com/1felek/frontspan/issues/57) and [Windows](https://github.com/1felek/frontspan/issues/58).
- Basic Next.js proxy and existing authentication integration, followed by an authorized pilot.
- Read-only Local Studio: deferred until the user workflow is validated ([backlog](docs/planning/STUDIO-FUTURE-BACKLOG.md)).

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

After building, run `node scripts/smoke-consumer.mjs` on Node 24.22.3 and 26.13.1 for the packed Core and CLI offline npm/pnpm consumer checks. See the [Sprint 6 package verification](docs/testing/SPRINT-06-PACKAGES.md) for the supported local producer commands, artifact hashes and limits. These checks do not certify registry provenance, a Next.js/React application, or a generated-code matrix. The installed `generate` workflow has separate macOS checks in its [runbook](scripts/first-generation-local/README.md), which CI does not run. The separate [Sprint 3 generated-consumer matrix](docs/testing/SPRINT-03-EXIT.md) requires the reviewed macOS profile for positive real-import execution. It does not certify mounted React hooks. Changesets and Playwright remain deferred until release and application fixtures exist.

## Project documentation

- [Sprint 3 delivery](docs/planning/SPRINT-03.md) and [exit verification](docs/testing/SPRINT-03-EXIT.md)
- [Sprint 4 approved scope](docs/planning/SPRINT-04-PROPOSAL.md) and [exit verification](docs/testing/SPRINT-04-EXIT.md)
- [Sprint 5 Local Studio proposal](docs/planning/SPRINT-05-PROPOSAL.md) (deferred)
- [Sprint 6 adoption guide](docs/testing/SPRINT-06-ADOPTION.md) and [exit record](docs/testing/SPRINT-06-EXIT.md)
- [Roadmap](docs/planning/ROADMAP.md)
- [Product requirements](docs/product/PRD.md)
- [Scope and acceptance criteria](docs/product/SCOPE.md)
- [Architecture](docs/architecture/ARCHITECTURE.md)
- [Decision register](docs/decisions/README.md) and [open decisions](docs/decisions/OPEN-DECISIONS.md)
- [Sprint 0](docs/planning/SPRINT-00.md), [Sprint 1](docs/planning/SPRINT-01.md), and [Sprint 2 exit](docs/testing/SPRINT-02-EXIT.md)
- [Agent instructions](AGENTS.md) and [Contributing](CONTRIBUTING.md)

## License

Apache License 2.0. See [LICENSE](LICENSE).
