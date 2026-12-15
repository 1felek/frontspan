# Sprint 6 package verification and handoff

[#105 / S6-01](https://github.com/1felek/frontspan/issues/105), from base `9bca12d89e8e32ab802d2b8d38999738cc2c61b3`. This is local pre-release evidence for the [S6-02 handoff](https://github.com/1felek/frontspan/issues/106), not publication approval. Use the commit containing this record and the archive hashes below to identify the candidate. Required GitHub CI, independent packaging/licensing review and maintainer approval are separate gates.

## Local producer and regression

Use Node `26.13.1` and pnpm `11.29.0` to build. With an already populated pnpm store, run `pnpm install --offline --frozen-lockfile --ignore-scripts` and `pnpm build` from the workspace root. The offline bootstrap cannot populate an empty store. For this run the store was copied into the isolated worktree and the install used `--store-dir .cache/s6-105/store`; 152 packages were reused, none downloaded.

For manual production, set `ARTIFACTS` to an absolute path to an existing empty directory. Use the following commands from the indicated directories after the build:

| Directory                                                | Command                                                                         |
| -------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `packages/core`                                          | `npm pack --offline --ignore-scripts --json --pack-destination "$ARTIFACTS"`    |
| `packages/cli`                                           | `pnpm --config.ignore-scripts=true pack --json --pack-destination "$ARTIFACTS"` |
| Resolved `packages/cli/node_modules/commander` directory | `npm pack --offline --ignore-scripts --json --pack-destination "$ARTIFACTS"`    |

Direct npm pack is supported for **Core**. The tracked [Core LICENSE](../../packages/core/LICENSE) is an exact copy of the [repository LICENSE](../../LICENSE); keep both files synchronized if the license changes. npm packs the package-local file without a lifecycle hook or reliance on the workspace root. The new regression failed at `frontspan-core-0.0.0.tgz: missing LICENSE` before the copy and passed afterward. **CLI** uses pnpm pack: pnpm includes the workspace LICENSE and rewrites `workspace:*` to `@frontspan/core@0.0.0` in the real packed manifest. Direct npm pack of CLI is not a supported producer. The Commander archive is a local repack of the frozen workspace install, not the original registry tarball.

## Archive inventory

Both Node producer runs gave byte-identical sets on macOS `27.2.1` (`26B131`), arm64. These hashes identify the actual retained compressed bytes, not a claim of reproducible gzip output on all hosts.

| Archive                    | Files / compressed bytes | SHA-256                                                            |
| -------------------------- | -----------------------: | ------------------------------------------------------------------ |
| `frontspan-core-0.0.0.tgz` |              40 / 53,346 | `5a1de2ac6bba12f55dd004ae5c5013fb6cb4a7765d7fae0eaba3d1d7ca2aab75` |
| `frontspan-cli-0.0.0.tgz`  |              21 / 33,512 | `ebd6d23b7f9ef3ccdb126b348ff07858b1fdb05a616db0aac4378ea5f26e2494` |
| `commander-15.1.0.tgz`     |              12 / 52,640 | `46e09905631bdf48e25da1840bb815773cd5d95a3708fab35a31cf4cab6065d7` |

- **Core:** manifest, README, Apache-2.0 LICENSE, 16 built JS/MJS files, 16 declarations and five configuration schemas (root, resource, endpoint, environment, preset; packed JSON values match source). The root is type-only at runtime. Config, writer, Sync transaction and strict JSON keep their existing export conditions. No runtime dependencies.
- **CLI:** manifest, README, Apache-2.0 LICENSE, `bin/frontspan.mjs` and 17 built JS/MJS files. Bin name `frontspan`; intentionally no module exports or public declarations. Only runtime edges: Core `0.0.0` and Commander `15.1.0`.
- **Licenses/notices:** both Frontspan archives contain the exact repository license (SHA-256 `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`). No separate Frontspan NOTICE is tracked and none is in these archives. Commander ships its own MIT LICENSE and has no runtime edges. The workspace TypeScript compiler and its licenses/notices are not distributed by these packages. This inventory is not independent licensing clearance for the workspace toolchain.
- The exact Frontspan file lists exclude raw source, tests, maps, bundled dependencies, Studio/UI, native addons, WASM and cache artifacts. [Codegen](../../packages/codegen/package.json) remains `private: true` and has no exports; it was neither packed for handoff nor installed or published. No new public contract was added.

## Offline consumer verification

Run from the built workspace with each exact Node pin on `PATH` (pnpm `11.29.0` for both). The optional evidence destination must not already exist. Without it, the script removes all temporary output. `pnpm test:pack` is the workspace alias on the contributor Node pin.

```sh
# Under Node 24.22.3 (npm 11.19.1):
FRONTSPAN_PACK_EVIDENCE_DIR=.cache/s6-105/node-24.22.3 node scripts/smoke-consumer.mjs
# Under Node 26.13.1 (npm 11.20.0):
FRONTSPAN_PACK_EVIDENCE_DIR=.cache/s6-105/node-26.13.1 pnpm test:pack
```

Both npm and pnpm passed on both pins (**4/4**). To install the retained set manually, verify the hashes first (`shasum -a 256` on macOS). Put the three archives in a shared parent of a fresh standalone consumer outside any workspace, with this `package.json` in the consumer:

```json
{
  "name": "synthetic-cli-consumer",
  "private": true,
  "dependencies": {
    "@frontspan/core": "file:../frontspan-core-0.0.0.tgz",
    "@frontspan/cli": "file:../frontspan-cli-0.0.0.tgz",
    "commander": "file:../commander-15.1.0.tgz"
  }
}
```

- **npm:** `npm install --offline --ignore-scripts --no-audit --no-fund --engine-strict`, then `npm ls --all --json --offline`. Smoke sets `npm_config_cache` to a fresh scratch directory.
- **pnpm:** add `"packageManager": "pnpm@11.29.0"` to the consumer manifest and create the local `pnpm-workspace.yaml` below. Run `pnpm --config.engine-strict=true install --offline --ignore-scripts --no-frozen-lockfile --store-dir "$STORE"` with `STORE` pointing to a fresh scratch store, then `pnpm list --depth=99 --json`. The local overrides resolve the two transitive edges from these tarballs; they do not patch either packed manifest. `--no-frozen-lockfile` creates the first disposable consumer lockfile, not a recommendation to relax an existing application lock.

```yaml
overrides:
  "@frontspan/core": "file:../frontspan-core-0.0.0.tgz"
  commander: "file:../commander-15.1.0.tgz"
```

Run `./node_modules/.bin/frontspan --version --json` and `./node_modules/.bin/frontspan validate --cwd /absolute/path/to/synthetic-project --json` with a project containing `{"schemaVersion":1,"project":{"name":"synthetic-project"}}` in `frontspan.config.json`. The automated smoke also checks installed manifests and physical dependency paths, all five schema exports, authored/effective config and strict JSON, strict NodeNext declarations, writer runtime, bundler/deep-import/CommonJS refusal boundaries, and actual CLI help/version/validate/doctor and preset missing-evidence/tamper behavior. Doctor uses synthetic layout markers; no Next.js package is installed by the smoke. The two leaves in each installed tree are Core and Commander, with no further edges.

## Retention and limits

The two `.cache/s6-105/node-<pin>/` directories in the packaging worktree retain their three tarballs and `evidence.json` (tar member lists, manifests, hashes, tool versions and raw installed trees). `.cache/s6-105/node-<pin>.log` records each smoke. Use the Node 26 set for transfer, verify the hashes again at the destination, and record the exact reviewed commit separately from the artifact hashes. These are ignored local files; a Git checkout alone does not retrieve them, and the report's raw absolute scratch paths are not usable install locations.

On Node `26.13.1`, `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm test`, `pnpm build`, and `pnpm build --force` passed. Workspace tests reported 1,090 Vitest passes and 27 review-gate passes. Three OpenAPI cases were skipped by existing gates: the opt-in Codegen bridge and two no-sandbox controls on this capable host. No hosted CI or independent review is asserted here.

Evidence covers local POSIX execution on this macOS arm64 host, exact Node/manager pins, the stated local archives, and manager offline mode with lifecycle scripts disabled (not OS-level network denial). No Linux/Windows or other Node patch verification was run for this candidate locally. Not verified: registry/provenance, Yarn, public bootstrap, a real Next.js/React integration, importer support on additional hosts, or deferred Studio/native functionality. The [baseline pack inventory](../planning/OPTION-C-PACK-BASELINE.md) is historical; its missing direct Core license result does not describe this candidate.
