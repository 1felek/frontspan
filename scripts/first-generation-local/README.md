# #107 standalone local-consent first generation

This is an unpublished, separately packed `@frontspan/cli` variant. It is not the organizational pilot (`package.py --pilot`), a public release or a Sync/runtime authority. It runs as the current non-elevated local user, with the reviewed macOS `sandbox-exec` Swagger worker layout. Installation and review of the artifact are the operator's responsibility; local consent is not organizational authorization, provenance attestation, or independent baseline acceptance.

## Setup

Build with Node 26.13.1 and pnpm 11.29.0. Use an external physical run directory, a directory of registry archives, and the unchanged #105 Core archive `frontspan-core-0.0.0.tgz` (SHA-256 `5a1de2ac6bba12f55dd004ae5c5013fb6cb4a7765d7fae0eaba3d1d7ca2aab75`).

```sh
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm build --force
python3 scripts/installed-producer/package.py fetch --standalone "$DEPS" # only if archives are missing
python3 scripts/installed-producer/package.py pack --standalone "$DEPS" "$RUN"
```

A separate tools directory can keep the application's existing dependencies and npm lockfile unchanged. In it, author this `package.json` (the two archives are in its parent):

```json
{
  "name": "frontspan-local-tools",
  "private": true,
  "packageManager": "pnpm@11.29.0",
  "dependencies": {
    "@frontspan/cli": "file:../frontspan-cli-local-0.0.0.tgz",
    "@frontspan/core": "file:../frontspan-core-0.0.0.tgz"
  }
}
```

Use `pnpm-workspace.yaml` in the same directory. The physical hoisted layout is required by the existing worker's exact path allowlist; the override prevents registry resolution of the unpublished Core pin.

```yaml
nodeLinker: hoisted
overrides:
  "@frontspan/core": "file:../frontspan-core-0.0.0.tgz"
```

Run `pnpm install --offline --ignore-scripts`. Verify the archive and physical installation before invoking the executable:

```sh
python3 scripts/installed-producer/package.py verify --standalone "$DEPS" \
  "$RUN/frontspan-cli-local-0.0.0.tgz" "$RUN/frontspan-core-0.0.0.tgz" \
  --producer-sha256 "$EXPECTED_SHA256" --consumer "$RUN/tools"
```

Use a digest obtained independently if verifying provenance; the packer's digest alone is only a local byte-comparison input.

## Developer workflow

Use a physical checkout path (for example from `pwd -P`) and explicitly identify the single authored endpoint every time. See the [tracked authored types-only fixture](fixture/), or run `python3 scripts/first-generation-local/stage.py "$RUN"` to stage two fresh disposable Next.js checkouts without Git history or access to the organizational pilot. This variant requires Codegen enabled, one destination-free local file resource under `frontspan/contracts/`, one `types-only` endpoint, no preset or selected profile, and the default `src/generated` root. Only original Swagger 2.0 and the existing self-contained snapshot projection are supported. Create safe, empty `src/generated/` and `src/generated/<domain>/` directories before generation; there must be no lock or generated files. Use physical, owned inputs and ordinary files, not links.

From the tools installation, for the synthetic `widgets.read` example:

```sh
pnpm exec frontspan validate --cwd "$PROJECT"
SNAPSHOT_TMP=$(mktemp "$RUN/widgets-snapshot.XXXXXXXX")
if pnpm exec frontspan generate --cwd "$PROJECT" --endpoint widgets.read --snapshot > "$SNAPSHOT_TMP"; then
  python3 - "$PROJECT" "$SNAPSHOT_TMP" <<'PYTHON'
from hashlib import sha256
from pathlib import Path
import sys

root = Path(sys.argv[1])
if not root.is_absolute() or root.resolve(strict=True) != root:
    raise SystemExit("Use a physical checkout path")
data = Path(sys.argv[2]).read_bytes()
parent = root
for part in ("frontspan", "contracts", ".snapshots", "widgets"):
    parent /= part
    if parent.is_symlink():
        raise SystemExit("Snapshot parent must not be a symlink")
    parent.mkdir(exist_ok=True)
path = parent / (sha256(data).hexdigest() + ".json")
with path.open("xb") as output:
    output.write(data)
print(path)
PYTHON
fi
```

`--snapshot` reports the canonical destination to **stderr** and emits only canonical bytes to **stdout**. The example derives the same filename for resource `widgets`, then exclusively creates it (`xb`): an existing file or symlink is refused, never replaced. For another endpoint, use its exact authored resource ID. Staging is outside the transaction. The generator does not create or edit the snapshot. Missing, modified or redirected inputs are rejected; the filesystem snapshot is independently pinned and compared to the exact import projection before replay. Neither exporting a snapshot nor staging it grants write authority. Review the snapshot before storing or sharing it; normalized contract data can still be confidential.

```sh
pnpm exec frontspan generate --cwd "$PROJECT" --endpoint widgets.read
pnpm exec frontspan generate --cwd "$PROJECT" --endpoint widgets.read --apply
pnpm exec frontspan generate --cwd "$PROJECT" --endpoint widgets.read --check
```

Preview and export never write project files or recovery state. `--apply` computes and shows its original exact plan, then asks for `yes` on an interactive terminal. Do not use piped input. There is no `--yes`, digest entry, receipt flag, launcher credential or noninteractive apply. The original digest stays in process; a change before prepare or locked recapture invalidates the plan. Core alone creates the types file, domain and root barrels, and the baseline lock (last), under the existing create-only writer and commit decision. No installs, HTTP calls, runtime code or changes to authored files are part of apply. A repeat apply is not an update; occupied destinations are refused. The app can import the generated types from the generated domain barrel with a TypeScript `import type`.

`--check` reads the current lock, local contract pin, staged snapshot, current authored selection and generated tree. It checks pinned baseline replay and matching artifact bytes, without importing Swagger or requesting a candidate. `clean` means local consistency only: it is not an independently accepted baseline and cannot defend against a party able to replace all the checkout evidence coherently. Read-only observation and the project mutex coordinate cooperative writers, not a hostile same-account filesystem writer; the transaction is not an atomic multi-file or power-loss durability guarantee.

## Exceptional recovery

Private custody uses an exclusive bounded slot per canonical checkout (one owner-only receipt and one claim marker) inside the physical user's `~/.frontspan-first-generation-v1`, outside the checkout. The receipt is retained before apply, and the attempt is durably claimed while Core holds the project lock. Never copy these files into the repository, share their contents, or use them as permission to apply. The current checkout's state and explicit operator consent determine eligibility; there is no organization ledger.

The CLI clears its own custody after refusal only on a receipt-bound signal from Core: either the initial read-only guard refused before any project writer mutation or lock attempt, or Core authenticated and released this attempt’s lock before staging. When it reports that custody was cleared, wait for any competing writer to finish and review a fresh plan before retrying. Neither `TX_BUSY` nor a missing lock proves a safe abort. An error during storage, lock acquisition (including an `EEXIST` race after the guard), or durability operations without a verified release leaves custody in place. If the project committed or recovery completed but private custody cleanup failed, the CLI reports that distinct outcome, exits `2`, and asks for local inspection instead of reporting full success.

If the CLI reports pending recovery or Core cleanup, **do not retry apply**. Run `pnpm exec frontspan generate --cwd "$PROJECT" --endpoint widgets.read --recover` on a terminal. Core previews discard, rollback or cleanup, and the CLI asks for consent to that exact recovery state. It will not invent a recovery action for a missing or ambiguous Core journal (including a crash after receipt retention but before lock creation), a divergent target or unverified private custody. Leave the receipt and checkout unchanged and seek local inspection in those cases. Successful apply and recovery remove the retained slot; the empty custody directory may remain.

## Acceptance replay

On a reviewed macOS host, the focused pipeline installs these tarballs into a fresh external tools directory, verifies the installed byte inventory before executing the CLI, and exercises `pnpm exec frontspan` through both pipes and a terminal. Pass `--next` with a populated npm cache to consume the actually applied files in a disposable copy of the existing Next.js app and run its unchanged typecheck/build scripts.

```sh
python3 scripts/first-generation-local/pipeline.py "$RUN" "$DEPS" --sha256 "$EXPECTED_SHA256" --next
```

The earlier `2a16d67` acceptance run used standalone archive `sha256:b6a85a117f252075ea35486494a74f1f0d9b9189c41db065c6ff05fd17b938de` and lock `sha256:f8db4bc0557afade7396b423ed8d985c12ef0da9d7aa2d219b4a58a3e94b8072`. The archived organizational pilot (`sha256:f9a7de3b7c5e87df5a85578e1acc8341463bf9eee52de3f6a0c6f4d56e4b47ff`) is not replaced by a repack from this branch; the rebuilt pilot necessarily includes updated shared Core bytes. Its authority model and CLI contract are unchanged.

The P1 follow-up passed the packed, byte-verified pnpm pipeline and Next.js 16.5.1 typecheck/build on Node 24.22.3 and 26.13.1 (macOS 27.2.1 arm64, pnpm 11.29.0). The installed tests changed the raw pin after the lock was acquired and verified safe abort, exact custody removal, and successful fresh retry. They also interrupted an apply and recovered by discard, then separately verified that a committed apply with a byte-identical replacement receipt exits `2` without deleting the replacement. The runbook's exclusive staging command refused a second write without changing the staged file. Standard packed CLI/Core smoke passed with npm and pnpm on both Node pins. The standalone bin also passed help/version, validate/doctor, and retained the normal scaffold release refusal for `init`, `create`, and `add` with or without scaffold approval flags.

- Standalone CLI: `sha256:ba9dfb2728bc993dfd78b1321cfa58bbcb1c1d070fb837b3fe32e1012ebb48bf` (byte-identical repack).
- Rebuilt pilot: `sha256:20ae6ddd79f498f62076c422e3fe62aeeea8f54bbe2eafb60b91053db858031a` (local comparison only, not a replacement for the archive).

These are author-local results, not hosted CI, an independent review of the follow-up, or an organizational handoff.

The initial-idle-guard follow-up passed the installed pipeline and Next.js typecheck/build on both Node pins. The Core test held a real competing config transaction open and verified its lock bytes and inode were unchanged; a fresh first-generation attempt succeeded after it completed. The installed test verified that the rejected invocation cleared its own receipt but left the foreign lock untouched. The #86 workflow passed 20/20 on each Node pin, including the unchanged breaking digest. No safe-abort signal was added for lock acquisition errors after the guard.

- Standalone CLI after the idle-guard follow-up: `sha256:3925491bc0d4daa2ed390bad1c5b9b5478fb96c4de9e9229f3ee56881631e8dc` (byte-identical repack).
- Rebuilt pilot for local comparison: `sha256:bd288fc96da6db56f61b28c3f900e4be33277b079a19b121ef4f6588be116f2b` (previous archives remain unchanged).
