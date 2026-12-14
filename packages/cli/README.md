# Frontspan CLI foundation

`@frontspan/cli` is a private ESM workspace package, not a released CLI. It uses Node 24.22.3 or 26.13.1 (or newer patches in those release lines). The exact `commander@15.1.0` dependency is MIT-licensed, supports Node >=22.12.0, ships ESM and TypeScript declarations, and adds no transitive runtime dependencies. See [#37](https://github.com/frontspan/frontspan/issues/37) for the dependency approval and verification evidence.

From a built workspace:

```sh
node packages/cli/bin/frontspan.mjs --help
node packages/cli/bin/frontspan.mjs --version
node packages/cli/bin/frontspan.mjs validate --cwd ./my-project --env dev --json
node packages/cli/bin/frontspan.mjs doctor --cwd ./my-project
```

- `--help`, `help`, and `--version` do not look for a project. `validate --help` and `doctor --help` describe the individual commands. The built-in `--help` flag short-circuits without reading evidence.
- `validate` checks effective configuration offline, using `--cwd` (relative to the invoking directory or absolute) or the invoking directory itself. It does not search ancestors, load `.env`, execute project code, import upstream contracts, or write to the project. Select a declared profile with `--env` or `FRONTSPAN_ENV`. If both are supplied they must agree; if neither is supplied the base config is selected, regardless of `NODE_ENV`.
- `doctor` checks the Node version, local Next.js App Router layout, package-manager markers, declared and installed Frontspan packages, and effective configuration. It uses the same explicit root and profile as `validate`. It does not run Next.js or a package manager, certify that an app builds, or treat a detected lockfile as proof of a frozen install. Unsupported or ambiguous project facts produce diagnostics.
- A project with preset pins fails closed without `--preset-evidence <absolute-file>`, even if the presets are installed. The option is available to `validate`, `doctor`, and `add` for an existing configuration; an invalid explicit bundle never falls back to validation without evidence.

`--json` writes one `{schemaVersion: 1, ok, command, diagnostics, data?}` result to stdout: `data.profile` (`null` for base) on validation success, `data.text` for help, or `data.version` for version. Doctor includes `data.nodeVersion`, redacted `data.project` facts (or `null` if inspection could not complete), and `data.configuration` with the validation outcome and the selected profile on success. Usage errors have command `cli`; diagnostics do not quote arguments, machine paths, or raw config. Without `--json`, successful results go to stdout and diagnostics go to stderr. Exit `0` means success, `1` means a plan needs review, and `2` means invalid input, conflict, or a failed or partial operation. A valid scaffold preview has `ok: true` but exits `1` because it has not been applied.

After a frozen workspace install, run `pnpm exec turbo run typecheck test --filter=@frontspan/cli`. Turbo builds core first; the CLI test task builds the binary and runs subprocess tests against it. These are not packed npm/pnpm consumer tests.

## Scaffold commands (Sprint 1)

- `frontspan init` previews initializing the selected existing Next.js App Router project. `frontspan add <module>` previews adding one module to an existing Frontspan project. `frontspan create <name>` previews a new project in the direct child `<name>` of the selected directory; pass `--cwd` to select the parent. A create name must be a lowercase slug, not a path.
- Preview is the default and makes no writes. Use `--package-manager npm` or `--package-manager pnpm` to choose a manager explicitly when supported. `add` can use the existing profile and preset-evidence options. Creation and initialization reject `--env` and ignore `FRONTSPAN_ENV` because they do not select an existing profile.
- If a preview is available, inspect its `planDigest`. The only apply invocation is the same command and inputs with `--apply --approve <planDigest>`. The service rebuilds the plan and checks revisions before writes; stale approvals must be previewed again. JSON uses `status` (`preview`, `applied`, `blocked`, or `partial`), with a digest for complete plans and redacted plan/step details where available. A partial result is a failure, not a rollback: inspect the reported completed and failed steps before taking further action.
- The private binary ships no approved release/artifact inventory or production installer. Missing approvals produce a blocked result, not an install or a successful scaffold. Tests exercise checked-in synthetic inputs with trusted in-process fixture adapters only. Existing configuration replacement requires a trusted caller that can retain the core recovery receipt; there is no CLI receipt flag, automatic rollback, arbitrary file writer, or installer passthrough.

## Preset evidence (Sprint 1)

Only a **trusted caller** should supply `--preset-evidence <absolute-file>`. Choose a regular file you control, at a canonical absolute path outside the selected project and any enclosing Git checkout. Use a canonical project root too. The CLI rejects symlink aliases and does not search for evidence in the project, read environment configuration for evidence, or download it. Being outside the project does **not** authenticate a file or its author.

The bundle is strict UTF-8 JSON v1: at most 256 KiB, 64 nested containers, and 512 uniquely named presets; unknown or duplicate keys are rejected. Supply exactly these fields (the example digests are placeholders and must be replaced with independently approved values):

```json
{
  "schemaVersion": 1,
  "packageManager": "npm",
  "lockfileDigest": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
  "presets": [
    {
      "package": "@example/frontspan-preset",
      "version": "1.0.0",
      "packageDirectory": "node_modules/@example/frontspan-preset",
      "expectedDigest": "sha256:0000000000000000000000000000000000000000000000000000000000000000"
    }
  ]
}
```

- `lockfileDigest` is the independently expected digest of the **exact bytes** of the frozen-install lockfile (`package-lock.json` for npm, `pnpm-lock.yaml` for pnpm; at most 8 MiB). `expectedDigest` is the independently approved digest of the **exact bytes** of `frontspan-preset.json`, not the registry tarball integrity. Both use `sha256:` followed by 64 lowercase hexadecimal digits. Do not derive either approved value from the checkout being verified.
- The caller attests to the frozen install. The CLI compares the selected local lockfile with the expected digest; it does not interpret lockfile contents as approval or prove which installer ran. It verifies each pinned preset is a direct exact stable dependency or dev dependency without overrides. Only standalone layouts are supported: npm's regular `node_modules/<package>` directory, or pnpm's conventional relative link to `node_modules/.pnpm/<capsule>/node_modules/<package>` within the same project. The capsule is `<package>@<version>` with a scoped name's `/` replaced by `+` (for example, `@example+frontspan-preset@1.0.0`). Hoisted pnpm, peer-suffixed or custom stores, junctions, workspace links, shrinkwrap, and conflicting manager markers are rejected. The package directory in the bundle is project-relative with `/` separators and must match the verified canonical layout.
- Core checks the **complete** pin set, the installed manifest identity and literal export, then hashes the actual preset bytes before decoding them. Missing, removed, mismatched or modified inputs fail closed, without paths or raw contents in diagnostics. The CLI rechecks local layout and lockfile after core validation to detect persistent changes. Do not run verification while another process changes the project; these reads do not form an atomic snapshot.

A successful result means the local project matches the supplied evidence. It does not prove the caller's authority, the install's history, or enterprise enforcement. Protected CI must supply the required pin set and approved digests independently of the checkout on every run; otherwise removal of all pins can look like an ordinary unpinned project. Enforced deployment and runtime policy are separate controls.

## Packed CLI smoke

With the workspace built and the repository toolchain installed, `node scripts/smoke-consumer.mjs` verifies packed core and installs the real packed CLI into temporary npm and pnpm consumers offline. The fixtures exercise verification against independently specified synthetic bytes; they do not certify package provenance or historical installer behavior.

## Read-only Studio (private integration)

`frontspan studio [--port <port>] [--no-open]` binds a foreground loopback server for the selected `--cwd` and profile. Install the exact matching `@frontspan/studio` package explicitly; other commands do not load Studio or Sync. A launch without `--no-open` opens the local browser only after binding. With `--no-open`, enter the separately displayed one-time pairing code in the browser. `--json` is not a Studio launch mode. The Node-only transport build ships a placeholder, not the dependency-backed browser views.

The installed CLI can inspect validated project configuration after session pairing and refuses offline Sync reads when trusted evidence is absent. The split packed smoke tests positive Sync through the same compiled service factory with synthetic evidence and packed exports. **It does not prove positive Sync through a standalone CLI invocation.** No CLI flag, environment variable, configuration file, or browser request provisions Sync evidence. There is no apply, recovery, config editing or upstream execution in Studio.
