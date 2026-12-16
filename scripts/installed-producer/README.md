# #107 private installed producer

This is an isolated packaging and read-only composition slice, not a new workspace package, CLI command, public export, or publisher. It co-emits selected OpenAPI and types-only Codegen build output into a private, local npm carrier (`exports: {}`, no bin). The #105 Core tarball stays separate and unchanged. Do not put the carrier on a registry or depend on its internal path from application code. The earlier scratch probe is separate evidence; this carrier does not include its CLI modifications, synthetic fixture or grant.

## Composition for the coordinating lane

- The integration owner verifies the exact producer/Core archives and dependency closure externally **before loading any producer code**. Install into verified, stable, physical npm directories; no pnpm linker, workspace fallback, or hostile installation-tree guarantee. The worker grants individual dependency roots and exact worker/decoder/schema/Core strict-JSON files; no application, virtual store, ancestor or Core package-wide grant. The worker still uses the reviewed macOS profile, Node permission flags, watchdog, IPC and admission bounds.
- Within a trusted co-emitted composition only, `dist/producer.mjs` illustrates two private calls: `captureSelectedSwagger({ rootFile, rawDigest, selection })` and `renderTypes(ir, generatedRoot)`. Authenticate the authorized checkout/locator, exact authored config and explicit selection outside the producer. Pass the **verified original-byte SHA-256** (`sha256:` plus lowercase hex), not the digest of a parse or a digest supplied by untrusted config. The importer compares its own bounded capture before decode or worker dispatch; it does not reopen the root to validate it or accept external reference grants. The pinned importer preflights the sandbox before reading the source. Repeat the exact capture under Core's lock if the coordinating lane has separate authority to recapture.
- Capture returns the catalog, operation findings and selected IR for the caller to reconcile with an independently supplied snapshot. `renderTypes` emits data only. The smoke renders directly from raw selected IR; an actual first baseline must render from verified snapshot replay, not treat this smoke's IR/output as recovery or publishable evidence. The caller owns snapshot authority, authored/revision binding, first-generation eligibility, writer/recovery, and baseline-only acceptance; this module grants none. Do not expose or rely on these module paths as permanent APIs.

## Reproduce locally

Requires Python 3, the repository Node/pnpm build pins, an empty evidence directory, and the retained #105 Core tarball named `frontspan-core-0.0.0.tgz` (see [#105 verification](../../docs/testing/SPRINT-06-PACKAGES.md)). `fetch` is the only step that needs registry access; it downloads the original tarballs and checks each SHA-512 against the frozen lock **before use**. It does not fetch or run package scripts. Reuse the fetched archives for all offline steps. `verify` takes the producer SHA-256 independently of the carrier; for a review handoff, obtain this from an authenticated, exact-build record, not from the carrier. The packaging output alone cannot serve as that record.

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

Run the following from the workspace root with `CONSUMER` set to that consumer's canonical absolute path. Use a fresh consumer per Node release. `--bin-links=false` keeps package-manager-generated dependency bin symlinks out of the verified carrier tree.

```sh
npm --prefix "$CONSUMER" install --offline --ignore-scripts --no-audit --no-fund \
  --engine-strict --bin-links=false --cache "$CONSUMER/../npm-cache"
python3 scripts/installed-producer/package.py verify "$EVIDENCE/deps" "$producer" "$core" \
  --producer-sha256 "$PRODUCER_SHA256" --consumer "$CONSUMER" > "$EVIDENCE/installed-inventory.json"
cp scripts/installed-producer/probe.mjs "$CONSUMER/probe.mjs"
node "$CONSUMER/probe.mjs"
```

The external verifier compares every bundled member byte to the matching original registry archive, including both URI versions and license/notice files, not just version fields. It compares first-party carrier members to the clean build, Core to the fixed #105 digest, and the installed trees to the archives. This is content provenance against the frozen lock and local build, not an independent reviewer verdict, license clearance, registry publisher attestation or protection against changes after verification. Run it in an independent reviewer checkout against their own clean build and authenticated artifact digests for a stronger handoff.

On a capable macOS host the probe checks three identical renders across two input roots, the prior three exact artifact content hashes, pin/refusal controls, the frame's original bytes, and refusal for a missing worker or exact nested dependency. It captures the real installed worker flags, then uses separate trusted test children to verify denied reads/writes and OS sandbox denial of file writes and loopback binds. No permission probes or fixture code are included in the archive. This does not prove a new external Next.js build, snapshot reconciliation, initial apply, recovery, accepted-baseline checks, or any positive Linux/Windows import path.
