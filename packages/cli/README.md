# Frontspan CLI foundation

`@frontspan/cli` is a private ESM workspace package, not a released CLI. It uses Node 24.22.3 or 26.13.1 (or newer patches in those release lines). The exact `commander@15.1.0` dependency is MIT-licensed, supports Node >=22.12.0, ships ESM and TypeScript declarations, and adds no transitive runtime dependencies. See [#37](https://github.com/frontspan/frontspan/issues/37) for the dependency approval and verification evidence.

From a built workspace:

```sh
node packages/cli/bin/frontspan.mjs --help
node packages/cli/bin/frontspan.mjs --version
node packages/cli/bin/frontspan.mjs validate --cwd ./my-project --env dev --json
node packages/cli/bin/frontspan.mjs doctor --cwd ./my-project
```

- `--help`, `help`, and `--version` do not look for a project. `validate --help` and `doctor --help` describe the individual commands.
- `validate` checks effective configuration offline, using `--cwd` (relative to the invoking directory or absolute) or the invoking directory itself. It does not search ancestors, load `.env`, execute project code, import upstream contracts, or write to the project. Select a declared profile with `--env` or `FRONTSPAN_ENV`. If both are supplied they must agree; if neither is supplied the base config is selected, regardless of `NODE_ENV`.
- `doctor` currently checks configuration only and exits with `CLI_DOCTOR_INSPECTION_UNAVAILABLE` when that check passes. It does not certify Node/Next compatibility, package-manager state, or installed modules. Project inspection will be wired in [#25](https://github.com/frontspan/frontspan/issues/25).
- The binary has no trusted preset evidence source yet. A project with a pinned preset fails closed, even if that preset is installed. The internal service takes explicit evidence and uses the Node-only `@frontspan/core/config` entry point. The CLI does not resolve secrets, baseline installed files, or confirm enterprise approval.

`--json` writes one `{schemaVersion: 1, ok, command, diagnostics, data?}` result to stdout: `data.profile` (`null` for base) on validation success, `data.text` for help, or `data.version` for version. Usage errors have command `cli`; diagnostics do not quote arguments, machine paths, or raw config. Without `--json`, help, version, and successful validation go to stdout and diagnostics go to stderr. Exit `0` means success and `2` means invalid input, config/IO failure, or incomplete doctor inspection. Exit `1` is reserved for drift or review-required commands; none are implemented here.

After a frozen workspace install, run `pnpm exec turbo run typecheck test --filter=@frontspan/cli`. Turbo builds core first; the CLI test task builds the binary and runs subprocess tests against it. These are not packed npm/pnpm consumer tests.

## Handoff to #25

- Integrate [#38](https://github.com/frontspan/frontspan/issues/38)'s internal inspector for doctor facts and redacted diagnostics; do not add parallel project or package-manager discovery. Its inspection facts are not frozen preset evidence.
- Review an offline evidence-source contract before implementing npm/pnpm adapters. A trusted caller would supply required pins, a frozen lock artifact independently pinned outside the checkout, and approved digests of the exact preset JSON bytes. Adapters would verify supported install layouts and return only canonical project-relative directories; ambiguous or unsupported sources fail closed. Registry tarball integrity is not the preset JSON file digest.
- Coordinate shared smoke changes with Agent A and verify the real packed CLI and core in clean npm and pnpm consumers on Node 24 and 26. Do not publish private packages.
