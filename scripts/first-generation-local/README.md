# #107 standalone local-consent first generation

This is an unpublished, separately packed `@frontspan/cli` variant. It is not the organizational pilot (`package.py --pilot`), a public release or a Sync/runtime authority. It runs as the current non-elevated local user, with the reviewed macOS `sandbox-exec` Swagger worker layout. Installation and review of the artifact are the operator's responsibility; local consent is not organizational authorization, provenance attestation, or independent baseline acceptance.

## Install in the existing npm app

Use a reviewed macOS host and a physical, private run directory outside the Frontspan workspace. Run each step only after the previous one succeeds. From the Frontspan source checkout, set `REPO=$(pwd -P)`, set `DEPS` to an absolute directory of pinned registry archives, and create `RUN=$(mktemp -d /private/tmp/frontspan-local.XXXXXXXX)`. Put the unchanged #105 `frontspan-core-0.0.0.tgz` in `RUN`. To build the standalone CLI there, use Node `26.13.1` and pnpm `11.29.0`:

```sh
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm build --force
python3 scripts/installed-producer/package.py fetch --standalone "$DEPS" # only if archives are missing
python3 scripts/installed-producer/package.py pack --standalone "$DEPS" "$RUN"
```

If using an already packed candidate, copy it into `RUN` instead of repacking over it. Set `EXPECTED_SHA256` to the reviewed standalone CLI digest. The packer's reported digest is a local byte-comparison input, not independent provenance.

```sh
verify_frontspan() {
  python3 "$REPO/scripts/installed-producer/package.py" verify --standalone "$DEPS" \
    "$RUN/frontspan-cli-local-0.0.0.tgz" "$RUN/frontspan-core-0.0.0.tgz" \
    --producer-sha256 "$EXPECTED_SHA256" "$@"
}
verify_frontspan
python3 "$REPO/scripts/first-generation-local/stage.py" "$RUN" app
cd "$RUN/app"
PROJECT=$(pwd -P)
```

`stage.py` copies the existing [#106 Next.js app](../../fixtures/projects/existing-next/) into a new directory, adds the [synthetic authored fixture](fixture/), and creates empty generated parents. For your own app, use a clean disposable checkout, author the equivalent files yourself and create the safe empty `src/generated/` and `src/generated/<domain>/` parents; do not overlay the fixture. Use ordinary owned files/directories, not links. Generation requires Codegen enabled, one destination-free local file resource under `frontspan/contracts/`, one explicitly selected `types-only` endpoint, no presets or selected profile, no baseline lock or generated files, and the default `src/generated` root. Only original Swagger 2.0 and the existing self-contained snapshot projection are supported.

From the app root (verified with Node `24.22.3`, npm `11.19.1`, and a populated npm cache):

```sh
npm install --offline --ignore-scripts --engine-strict --strict-peer-deps --no-audit --no-fund \
  --save-dev --save-exact ../frontspan-cli-local-0.0.0.tgz ../frontspan-core-0.0.0.tgz
npm ci --offline --ignore-scripts --engine-strict --strict-peer-deps --no-audit --no-fund
verify_frontspan --consumer "$PROJECT"
```

Keep both archives at the same relative paths for `npm ci`. This updates the app's own `package.json` and `package-lock.json` to add the two file dev dependencies; it does not migrate the manager or replace the app's dependency pins. Review the diff. Both archives are necessary: the CLI pins unpublished Core `0.0.0`, and the physical npm layout keeps the worker and its bundled dependencies inside `node_modules/@frontspan/cli` for its existing allowlist. No overrides, pnpm lockfile, or separate tools install are needed. Stop if archive or installed-byte verification fails.

## Generate from the app root

Use the verified local bin. Every generation command below selects `widgets.read`; no `--cwd` is needed when running from the physical app root.

```sh
frontspan_local() { ./node_modules/.bin/frontspan "$@"; }
frontspan_local validate
SNAPSHOT_TMP=$(mktemp "$RUN/widgets-snapshot.XXXXXXXX")
frontspan_local generate --endpoint widgets.read --snapshot > "$SNAPSHOT_TMP"
```

Alternatively, with pnpm `11.29.0` already available on `PATH`, define `frontspan_local() { pnpm --pm-on-fail=ignore --config.verify-deps-before-run=false exec frontspan "$@"; }` **after verifying the npm install**. Plain `pnpm exec` refuses an npm-pinned project; bypassing only the manager check can trigger an implicit install and disturb the npm tree. Use both flags together for **exec only**, or use the direct bin. Do not use `pnpm install` in the npm app.

After a successful export, review the exact stdout bytes before staging. `--snapshot` prints the expected destination to stderr; compare that path with the helper's output. Pass the endpoint's authored **resource ID**, `widgets` here, not `widgets.read`.

```sh
python3 "$REPO/scripts/first-generation-local/stage_snapshot.py" "$PROJECT" widgets "$SNAPSHOT_TMP"
frontspan_local generate --endpoint widgets.read
frontspan_local generate --endpoint widgets.read --apply
frontspan_local generate --endpoint widgets.read --check
```

The helper derives the content-addressed filename, does not follow links in the staging parents, and creates the file exclusively. It never replaces an existing file or symlink. Staging is outside the transaction and does not authorize apply. The CLI independently compares the exact import projection to the staged bytes before replay. Normalized snapshots may include sensitive contract data, including data beyond the chosen operation; review before storing or sharing them.

Preview and export never write project files or recovery state. `--apply` computes and shows its original exact plan, then asks for `yes` on an interactive terminal. Do not use piped input. There is no `--yes`, digest entry, receipt flag, launcher credential or noninteractive apply. The original digest stays in process; a change before prepare or locked recapture invalidates the plan. Core alone creates the types file, domain and root barrels, and the baseline lock (last), under the existing create-only writer and commit decision. No installs, HTTP calls, runtime code or changes to authored files are part of apply. The writer also leaves a self-ignored `.cache/frontspan-transactions/.gitignore`, which the plan does not list. A repeat apply is not an update; occupied destinations are refused. The app can import the generated types from the generated domain barrel with a TypeScript `import type`.

`--check` reads the current lock, local contract pin, staged snapshot, current authored selection and generated tree. It checks pinned baseline replay and matching artifact bytes, without importing Swagger or requesting a candidate. `clean` means local consistency only: it is not an independently accepted baseline and cannot defend against a party able to replace all the checkout evidence coherently. Read-only observation and the project mutex coordinate cooperative writers, not a hostile same-account filesystem writer; the transaction is not an atomic multi-file or power-loss durability guarantee.

## Exceptional recovery

Private custody uses an exclusive bounded slot per canonical checkout (one owner-only receipt and one claim marker) inside the physical user's `~/.frontspan-first-generation-v1`, outside the checkout. The location follows `HOME`, so use the same `HOME` for apply and `--recover`. The receipt is retained before apply, and the attempt is durably claimed while Core holds the project lock. Never copy these files into the repository, share their contents, or use them as permission to apply. The current checkout's state and explicit operator consent determine eligibility; there is no organization ledger.

The CLI clears its own custody after refusal only on a receipt-bound signal from Core: either the initial read-only guard refused before any project writer mutation or lock attempt, or Core authenticated and released this attempt’s lock before staging. When it reports that custody was cleared, wait for any competing writer to finish and review a fresh plan before retrying. Neither `TX_BUSY` nor a missing lock proves a safe abort. An error during storage, lock acquisition (including an `EEXIST` race after the guard), or durability operations without a verified release leaves custody in place. If the project committed or recovery completed but private custody cleanup failed, the CLI reports that distinct outcome, exits `2`, and asks for local inspection instead of reporting full success.

If the CLI reports pending recovery or Core cleanup, **do not retry apply**. Run `frontspan_local generate --endpoint widgets.read --recover` from the app root on a terminal. Core previews discard, rollback or cleanup, and the CLI asks for consent to that exact recovery state. It will not invent a recovery action for a missing or ambiguous Core journal (including a crash after receipt retention but before lock creation), a divergent target or unverified private custody. Leave the receipt and checkout unchanged and seek local inspection in those cases. Successful apply and recovery remove the retained slot; the empty custody directory may remain.

## Build the same app

For the synthetic fixture, add `app/widget-input.ts` (outside generated ownership):

```ts
import type { ReadWidgetInput } from "../src/generated/widgets/index.js";

export function widgetInput(id: string): ReadWidgetInput {
  return { path: { id } };
}
```

In `app/page.tsx`, import `widgetInput` from `./widget-input` and replace `key={sku}` with `key={widgetInput(sku).path.id}`. Run the app's unchanged scripts, then check the same baseline again:

```sh
export NEXT_TELEMETRY_DISABLED=1
npm run typecheck
npm run build
frontspan_local generate --endpoint widgets.read --check
```

**Historical evidence.** The digests and results below were recorded for earlier carriers that bundled the previous Hyperjump validator. They do not describe archives built from this source, and those archives are not cleared for redistribution. Obtain the expected digests for the current candidate from its reviewed #107 delivery record.

Project-local replay on macOS 27.2.1 arm64 (Node `24.22.3`, npm `11.19.1`, pnpm `11.29.0`, Next.js `16.5.1`): the frozen CLI archive rebuilt byte-identically, both archives passed the installed-byte verifier after `npm ci`, and every pre-existing non-root npm lock entry was unchanged. From the app root, the two-flag `pnpm exec` path passed export, preview, interactive apply and check; direct-bin check also passed. Missing snapshot, duplicate stage, no TTY and declined consent refused. The app's own typecheck and production build passed, `/` was prerendered, and post-build check was clean. No pnpm install or pnpm files were needed in the accepted app copy.

| Replay evidence                                                | SHA-256                                                            |
| -------------------------------------------------------------- | ------------------------------------------------------------------ |
| Standalone CLI from `4dd4f61c22b886cd0eb1dcbdebdda45c3a4a44c3` | `3925491bc0d4daa2ed390bad1c5b9b5478fb96c4de9e9229f3ee56881631e8dc` |
| Unchanged #105 Core archive                                    | `5a1de2ac6bba12f55dd004ae5c5013fb6cb4a7765d7fae0eaba3d1d7ca2aab75` |
| npm app lockfile after adding both dev dependencies            | `9121a691859dc856cb346a8c3d8a6c4f1fe1bb799d58ebe88f7a46bc6af17afd` |
| Canonical `widgets` snapshot                                   | `2ae468de0203da76966f441185c76ed3b0466e06780847b0cc7ccac77e1209ef` |
| Applied `frontspan/frontspan.lock.json`                        | `f8db4bc0557afade7396b423ed8d985c12ef0da9d7aa2d219b4a58a3e94b8072` |

## Separate regression replay

The unchanged focused pipeline uses a separate pnpm tools install for failure and recovery coverage. It is not the project-local install above. On a reviewed macOS host run it in a fresh run directory containing the two archives. `--next` additionally builds its disposable app copy with a populated npm cache.

```sh
python3 scripts/first-generation-local/pipeline.py "$RUN" "$DEPS" --sha256 "$EXPECTED_SHA256" --next
```

The remaining results in this section are also historical evidence from earlier carriers.

The earlier `2a16d67` acceptance run used standalone archive `sha256:b6a85a117f252075ea35486494a74f1f0d9b9189c41db065c6ff05fd17b938de` and lock `sha256:f8db4bc0557afade7396b423ed8d985c12ef0da9d7aa2d219b4a58a3e94b8072`. The archived organizational pilot (`sha256:f9a7de3b7c5e87df5a85578e1acc8341463bf9eee52de3f6a0c6f4d56e4b47ff`) is not replaced by a repack from this branch; the rebuilt pilot necessarily includes updated shared Core bytes. Its authority model and CLI contract are unchanged.

The P1 follow-up passed the packed, byte-verified pnpm pipeline and Next.js 16.5.1 typecheck/build on Node 24.22.3 and 26.13.1 (macOS 27.2.1 arm64, pnpm 11.29.0). The installed tests changed the raw pin after the lock was acquired and verified safe abort, exact custody removal, and successful fresh retry. They also interrupted an apply and recovered by discard, then separately verified that a committed apply with a byte-identical replacement receipt exits `2` without deleting the replacement. The runbook's exclusive staging command refused a second write without changing the staged file. Standard packed CLI/Core smoke passed with npm and pnpm on both Node pins. The standalone bin also passed help/version, validate/doctor, and retained the normal scaffold release refusal for `init`, `create`, and `add` with or without scaffold approval flags.

- Standalone CLI: `sha256:ba9dfb2728bc993dfd78b1321cfa58bbcb1c1d070fb837b3fe32e1012ebb48bf` (byte-identical repack).
- Rebuilt pilot: `sha256:20ae6ddd79f498f62076c422e3fe62aeeea8f54bbe2eafb60b91053db858031a` (local comparison only, not a replacement for the archive).

These are author-local results, not hosted CI, an independent review of the follow-up, or an organizational handoff.

The initial-idle-guard follow-up passed the installed pipeline and Next.js typecheck/build on both Node pins. The Core test held a real competing config transaction open and verified its lock bytes and inode were unchanged; a fresh first-generation attempt succeeded after it completed. The installed test verified that the rejected invocation cleared its own receipt but left the foreign lock untouched. The #86 workflow passed 20/20 on each Node pin, including the unchanged breaking digest. No safe-abort signal was added for lock acquisition errors after the guard.

- Standalone CLI after the idle-guard follow-up: `sha256:3925491bc0d4daa2ed390bad1c5b9b5478fb96c4de9e9229f3ee56881631e8dc` (byte-identical repack).
- Rebuilt pilot for local comparison: `sha256:bd288fc96da6db56f61b28c3f900e4be33277b079a19b121ef4f6588be116f2b` (previous archives remain unchanged).
