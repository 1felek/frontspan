# #107 private installed producer

The base producer co-emits selected OpenAPI and types-only Codegen build output into a private, local npm carrier (`exports: {}`, no bin). The #105 Core tarball stays separate and unchanged. This is not a new workspace package or public export. The [exact-asset licensing acceptance](https://github.com/1felek/frontspan/issues/118#issuecomment-8043479846) permits fresh verified private artifacts only; it does not clear historical carrier bytes or authorize merge, registry publication, or production admission. Do not depend on the carrier's internal paths from application code.

## Composition for the coordinating lane

- The integration owner verifies the exact producer/Core archives and dependency closure externally **before loading any producer code**. Install into verified, stable, physical directories; no symlinked dependency roots, workspace fallback, or hostile installation-tree guarantee. The worker grants individual `jsonschema` and `js-yaml` roots and exact worker/adapter/decoder/schema/Core strict-JSON files; `argparse` is an installed dependency, not a worker read grant. There is no application, virtual-store, ancestor or Core package-wide grant. The worker still uses the reviewed macOS profile, Node permission flags, watchdog, IPC and admission bounds.
- Within a trusted co-emitted composition only, `dist/producer.mjs` illustrates two private calls: `captureSelectedSwagger({ rootFile, rawDigest, selection })` and `renderTypes(ir, generatedRoot)`. Authenticate the authorized checkout/locator, exact authored config and explicit selection outside the producer. Pass the **verified original-byte SHA-256** (`sha256:` plus lowercase hex), not the digest of a parse or a digest supplied by untrusted config. The importer compares its own bounded capture before decode or worker dispatch; it does not reopen the root to validate it or accept external reference grants. The pinned importer preflights the sandbox before reading the source. Repeat the exact capture under Core's lock if the coordinating lane has separate authority to recapture.
- Capture returns the catalog, operation findings and selected IR for the caller to reconcile with an independently supplied snapshot. `renderTypes` emits data only. The smoke renders directly from raw selected IR; an actual first baseline must render from verified snapshot replay, not treat this smoke's IR/output as recovery or publishable evidence. The caller owns snapshot authority, authored/revision binding, first-generation eligibility, writer/recovery, and baseline-only acceptance; this module grants none. Do not expose or rely on these module paths as permanent APIs.

## Carrier inventory

The base bundles `jsonschema@1.5.0` (no runtime dependencies) and `js-yaml@5.5.0` with `argparse@3.0.4`. `--pilot` adds `typescript@6.0.3` and emits `frontspan-first-generation-pilot-0.0.0.tgz`; `--standalone` adds TypeScript and `commander@15.1.0` and emits `frontspan-cli-local-0.0.0.tgz`. Use the same mode for `fetch`, `pack`, and `verify`. See the separate [pilot](../first-generation-pilot/README.md) and [standalone](../first-generation-local/README.md) instructions; the base probe below is not standalone CLI acceptance.

All three modes require the OpenAPI build's two unmodified schemas under `dist/resolve/` and copy its verified `LICENSE`, `NOTICE`, and `licenses/` texts to the corresponding archive-root paths. The exact Draft 4 BSD-3-Clause text is separate from the Swagger Apache-2.0 attribution and the `jsonschema` MIT text. The original registry `jsonschema` `LICENSE` and `README.md` also remain byte-identical in the bundle. See the [exact-asset determination](../../docs/research/DRAFT-04-ASSET-LICENSING.md). The packer does not download or regenerate trusted schemas or notices. It marks first-party JavaScript only where it rewrites the packed copy.

## #127 P1 synthetic inventory verification

Run `python3 -B scripts/installed-producer/test_inventory.py` with each pinned Node/npm pair first on `PATH`. The private pilot targets case-insensitive macOS with Node 24.22.3/npm 11.19.1 (Arborist 9.9.1) and Node 26.13.1/npm 11.20.0 (Arborist 9.9.2). The tests use the local npm copies as references, not as new verifier dependencies.

- Only this private pilot’s package-lock-only inventory (baseline and candidate) requires `overrides` in the app’s root `package.json` to be absent or an empty JSON object. Duplicate keys, malformed values and all nonempty maps are refused, even when the installed version satisfies an override. Arborist can replace a transitive `a → b@^1` with `b@2.0.0`, making installed `b@1.0.0` invalid. The verifier does not evaluate overrides or strip or rewrite manifest or lock bytes. This is not a product-wide npm restriction.
- `Shrinkwrap.load` selected the root package lock with a derived hidden cache, and the competing shrinkwrap with either exact or case-aliased spelling. The package-lock-only profile refuses any entry at npm's root shrinkwrap lookup, even a dangling symlink. `node_modules/.package-lock.json` may be a physical regular file but supplies no evidence.
- Arborist `Node.edgesOut` and `Shrinkwrap.metaFromNode`: 138 comparisons per pin (15 declaration masks plus 8 optional-peer variants, each with 2 root and 4 non-root placements). Compare effective spec, destination, missing and `PEER LOCAL` errors; semver satisfaction is separate. A local child cannot satisfy an effective non-root peer, even with an eligible ancestor.
- Both `bin-links` 6.0.2 copies use `npm-normalize-package-bin` 5.0.0. Ten normalization comparisons per pin include repeated basenames (last wins). Only safe relative array paths are admitted. Raw manifests remain unchanged; sibling ownership follows the exact installed winner, with `frontspan` fixed to the standalone CLI.
- Node `fs.accessSync` with `X_OK`: five owner modes on each of two links per pin, including refusal of `0641`. This checks access for the invoking identity without executing a bin.

These are synthetic checks of a stable physical tree, not install, carrier, external app or runtime acceptance. They do not model npm scheduling or JavaScript module exports.

## Reproduce the base producer locally

Requires Python 3, Node `26.13.1`, pnpm `11.29.0`, a populated workspace store, an empty private evidence directory, and a separate #105 Core tarball named `frontspan-core-0.0.0.tgz` matching the fixed digest in the [#105 verification](../../docs/testing/SPRINT-06-PACKAGES.md). Do not substitute a Core pack from the successor's changed workspace. `fetch` is the only step that needs registry access; it obtains the original tarballs and checks each SHA-512 against the frozen lock **before use**. It does not run package scripts. Use those original dependency inputs for offline verification. Obtain the expected producer SHA-256 from an authenticated, exact-build record independent of the archive under test; packaging output alone is not independent evidence.

```sh
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm build --force
mkdir "$EVIDENCE/deps"
python3 scripts/installed-producer/package.py fetch "$EVIDENCE/deps"
python3 scripts/installed-producer/package.py pack "$EVIDENCE/deps" "$EVIDENCE"

# Set PRODUCER_SHA256 from the separate expected artifact record.
producer="$EVIDENCE/frontspan-first-generation-producer-0.0.0.tgz"
core="$EVIDENCE/frontspan-core-0.0.0.tgz"
python3 scripts/installed-producer/package.py verify "$EVIDENCE/deps" "$producer" "$core" \
  --producer-sha256 "$PRODUCER_SHA256" > "$EVIDENCE/archive-inventory.json"
```

Create a fresh standalone consumer outside the workspace. Place copies of both archives in its parent and save this as the consumer's `package.json`:

```json
{
  "name": "producer-probe",
  "private": true,
  "dependencies": {
    "@frontspan/core": "file:../frontspan-core-0.0.0.tgz",
    "@frontspan/first-generation-producer": "file:../frontspan-first-generation-producer-0.0.0.tgz"
  }
}
```

Run the following from the workspace root with `CONSUMER` set to the consumer root's canonical absolute path (not `node_modules`). Use a fresh consumer on each of Node `24.22.3` and `26.13.1`. `--bin-links=false` keeps package-manager-generated dependency bin symlinks out of the verified base or pilot carrier tree. Do not use it for the standalone CLI, whose verifier requires the physical executable and the `frontspan` bin link.

```sh
npm --prefix "$CONSUMER" install --offline --ignore-scripts --no-audit --no-fund \
  --engine-strict --bin-links=false --cache "$CONSUMER/../npm-cache"
python3 scripts/installed-producer/package.py verify "$EVIDENCE/deps" "$producer" "$core" \
  --producer-sha256 "$PRODUCER_SHA256" --consumer "$CONSUMER" > "$EVIDENCE/installed-inventory.json"
cp scripts/installed-producer/probe.mjs "$CONSUMER/probe.mjs"
node "$CONSUMER/probe.mjs"
```

The external verifier compares every bundled member byte to the matching original registry archive, including license and attribution files, not just version fields. It compares first-party carrier members to the clean build and deterministic rewrites, and Core to the fixed #105 digest. With `--consumer` it also compares the physical installed trees to the archives. Its JSON includes the dependency inventory and the size and SHA-256 of each trusted schema and notice asset in `openapiAssets`. This is content provenance against the frozen lock and local build, not an independent reviewer verdict, registry publisher attestation, or protection against changes after verification. Run it in an independent reviewer checkout against a separate clean build and authenticated artifact digests.

On a capable macOS host the probe checks three identical renders across two input roots, the prior three exact artifact content hashes, pin/refusal controls, the frame's original bytes, and installed worker/dependency refusal. It captures the real installed worker flags, then uses separate trusted test children to verify denied reads/writes and OS sandbox denial of file writes and loopback binds. No permission probes or fixture code are included in the archive. This does not prove a new external Next.js build, snapshot reconciliation, initial apply, recovery, accepted-baseline checks, or any positive Linux/Windows import path.
