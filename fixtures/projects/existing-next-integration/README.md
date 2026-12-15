# North Quay Supply: manual Frontspan adoption

[#106 / S6-02](https://github.com/1felek/frontspan/issues/106) adds the private Frontspan CLI and Core to the [working Next.js inventory app](../existing-next/README.md) without changing the app source. The immutable pre-integration control is `34397d67d31e6b80d5ddbc5fa971461f5a7b6b20`. This is adoption evidence for a candidate, not a released install path or an example of a Frontspan API call.

## Produce or obtain the landed archives

The immutable packaging source is [#105 / PR #111 as landed at `71ef6fdb9e899876e5824f7fce588d3c2e8b57db`](https://github.com/1felek/frontspan/blob/71ef6fdb9e899876e5824f7fce588d3c2e8b57db/docs/testing/SPRINT-06-PACKAGES.md). The re-verification ran the tracked producer from #112's local base-update commit `4be130a34917cee5f7ce56da5a9eef4746cc4e39`, whose packaging inputs are unchanged from that landed base. The new archives matched the original #105 handoff hashes byte for byte. The Commander input is a local repack, not a substitute registry tarball.

To reproduce, run the landed producer on macOS arm64 with Node `26.13.1`, npm `11.20.0`, and pnpm `11.29.0`. Use a populated pnpm store and an evidence directory that does not yet exist. From the chosen producer checkout root:

```sh
node --version
npm --version
pnpm --version
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm build --force
FRONTSPAN_PACK_EVIDENCE_DIR=.cache/s6-106/pack-node-26.13.1 pnpm test:pack
```

Obtain the three archives from this output or from the coordinator, then verify them against [`SHA256SUMS`](SHA256SUMS) in the next step. Do not proceed if a checksum differs. Git contains neither the archives nor the generated `evidence.json`; these are local artifacts, not published packages, and the hashes do not promise identical compression output on other hosts.

## Inputs and external layout

Use Node `24.22.3` and npm `11.19.1` for the real app.

Run the following in a POSIX shell from the repository root. Set `ARCHIVE_SOURCE` to the absolute directory containing the three input archives. Stop on any failed command. The app and archives must remain siblings under the scratch directory; keeping the archives outside the app avoids including them in application sources.

```sh
set -eu
: "${ARCHIVE_SOURCE:?Set ARCHIVE_SOURCE to the absolute path of the retained #105 archives}"
repo=$(pwd -P)
fixture="$repo/fixtures/projects/existing-next-integration"
root=$(mktemp -d /tmp/frontspan-next-adoption.XXXXXX)
mkdir "$root/app" "$root/artifacts"
for archive in frontspan-cli-0.0.0.tgz frontspan-core-0.0.0.tgz commander-15.1.0.tgz; do
  cp "$ARCHIVE_SOURCE/$archive" "$root/artifacts/"
done
(cd "$root/artifacts" && shasum -a 256 -c "$fixture/SHA256SUMS")
cp -R "$repo/fixtures/projects/existing-next/." "$root/app/"
cd "$root/app"
export NEXT_TELEMETRY_DISABLED=1
export npm_config_cache="$root/npm-cache"
export npm_config_registry=https://registry.npmjs.org
node --version
npm --version
```

## Build first, then install and configure manually

The initial locked install populates the fresh cache from the public npm registry for the existing Next.js app only. After the first `npm run build`, run `npm run start -- --port 0` if checking the baseline server. Use the same HTTP expectations as the post-adoption check below, stop the server, then continue with the adoption install. Adoption runs npm in offline mode with lifecycle scripts disabled. No live business upstream is contacted at any point.

```sh
npm ci --ignore-scripts --engine-strict --strict-peer-deps --no-audit --no-fund
npm run typecheck
npm run build

npm install --package-lock-only --save-dev --save-exact --offline \
  --ignore-scripts --engine-strict --strict-peer-deps --no-audit --no-fund \
  ../artifacts/frontspan-cli-0.0.0.tgz ../artifacts/frontspan-core-0.0.0.tgz \
  ../artifacts/commander-15.1.0.tgz
npm pkg set 'devDependencies.@frontspan/cli=0.0.0' \
  'devDependencies.@frontspan/core=0.0.0' 'devDependencies.commander=15.1.0'
npm install --package-lock-only --offline \
  --ignore-scripts --engine-strict --strict-peer-deps --no-audit --no-fund
npm ci --offline --ignore-scripts --engine-strict --strict-peer-deps --no-audit --no-fund

cp "$fixture/frontspan.config.json" .
./node_modules/.bin/frontspan --version --json
./node_modules/.bin/frontspan doctor --cwd "$(pwd -P)" --json
./node_modules/.bin/frontspan validate --cwd "$(pwd -P)" --json
node "$fixture/verify.mjs" "$(pwd -P)"
```

The first npm command that mentions the tarballs generates integrity records from the actual bytes. The temporary `file:` **manifest declarations** are not accepted as exact version pins by `doctor`; change them to the exact versions using `npm pkg set`, then let npm reconcile the lockfile from its existing resolution. No lockfile edits by hand, overrides, registry lookup for the private packages, or `init`/`add`/`create` invocation is needed. Keep Commander as a direct development pin to resolve the CLI's transitive edge from the verified repack. Do not run an unlocked update or drop the sibling archives: the exact manifest versions alone do not identify these private bytes.

The verifier confirms that `npm ci` installed the pinned tree, that all existing app and dependency records are preserved, and that the installed CLI succeeds and refuses invalid inputs as expected. It creates and removes a `pnpm-lock.yaml` marker to test ambiguity in the disposable app; do not run it concurrently with another operation in that app. Invalid config and missing preset evidence are tested in a separate temporary root; no preset package or fabricated approval is installed.

## Rebuild and serve the adopted app

```sh
rm -rf .next
npm run typecheck
npm run build
npm run start -- --port 0
```

Remove `.next` only in this disposable copy to force a new production output. Use the printed loopback `Local` URL: `/` must return `200` with the same three inventory items and 2-of-3 reorder summary; its linked stylesheet must return `200`; `/not-in-the-catalog` must return `404`. Stop the server with Ctrl-C.

## External changes and recorded results

| External path | Change from baseline |
| --- | --- |
| `frontspan.config.json` | Added manually from the checked-in v1 config. No presets, resources, endpoints or runtime configuration. |
| `package.json` | Added exactly three development pins. Existing scripts, dependencies, manager and Node requirements unchanged. |
| `package-lock.json` | npm-generated v3; added three root development declarations and three package records with relative `file:../artifacts/` resolutions and archive integrity. All baseline lock entries unchanged. |
| `app/`, `tsconfig.json`, `.gitignore`, `README.md` | Unchanged, byte for byte. |

The external lock and install products are not checked into this repository. Re-running with the exact inputs regenerates the lock; the recorded integrated `package-lock.json` SHA-256 is `baab44413daa47532fe3fb30fa91bc28453f7e62f1de0bb5aa073a0006b90f5f`.

Verified on macOS 27.2.1 arm64 using Node `24.22.3` and npm `11.19.1`. All three archive hashes matched. Locked npm install, type check and production build passed before and after adoption. The installed bin reported version `0.0.0`; `doctor` and `validate` both returned `0`. Doctor recognized the npm standalone App Router app and both exact Frontspan pins. Refusals returned `2`:

| Control | Installed CLI diagnostic |
| --- | --- |
| Select `app/` inside the real app instead of the project root | `MANIFEST_MISSING` (`doctor`); `CFG_MISSING_ROOT` (`validate`) |
| Add a second package-manager lock marker | `MANAGER_AMBIGUOUS` (`doctor`) |
| Set a non-string project name | `CFG_SCHEMA_INVALID` (`validate`) |
| Pin a synthetic preset without evidence | `CFG_PRESET_EVIDENCE` (`validate`) |

Before and after adoption, the production server returned `200` for the page and stylesheet and `404` for the unknown route. Both servers were stopped afterward. The baseline files were byte-identical before adoption, and the adopted app's tracked inputs and regenerated lockfile were byte-identical after its build and serve checks. No Frontspan Codegen package or runtime operation was installed or exercised in the consumer.

On workspace Node `26.13.1` with pnpm `11.29.0`, `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm test`, and `pnpm build` passed. The standard Turbo checks reused local cache results; `pnpm build --force` rebuilt all five package tasks before packing. Workspace tests reported 1,090 Vitest passes, three existing gated OpenAPI skips, and 27 review-gate passes. The landed producer passed its npm/pnpm packed-consumer regressions on Node `26.13.1` (`pnpm test:pack`) and Node `24.22.3` (`node scripts/smoke-consumer.mjs`), with matching archive hashes on both pins. Local logs and both archive sets are retained under `.cache/s6-106/landed-71ef6fd/` in the author worktree; the external app used the `node-26.13.1/` set.

#111 has landed. #112 still requires fresh independent review and native CI on its exact candidate, plus explicit maintainer approval before merge. This verification does not cover #107.
