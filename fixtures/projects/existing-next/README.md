# North Quay Supply: pre-integration Next.js baseline

This standalone App Router app is the pre-Frontspan control for [#106](https://github.com/1felek/frontspan/issues/106). The inventory catalog shows packing supplies, available quantities, and reorder thresholds, including an item exactly at its threshold and one out of stock. All data is invented and local to the app. There are no upstream requests, credentials, external assets, or Frontspan packages/configuration.

Next.js 16 and the paired React/React DOM 19 releases provide the app runtime. TypeScript and the Node/React type declarations are the only direct development dependencies. The private manifest pins all direct versions, and the checked-in npm lockfile fixes the dependency graph. This fixture is not a pnpm workspace package; install it only in the external copy.

## Reproduce in a clean external directory

Use Node `24.22.3` and npm `11.19.1` to reproduce the recorded check. Run from the Frontspan checkout root at the baseline commit:

```sh
app_dir=$(mktemp -d /tmp/frontspan-next-baseline.XXXXXX)
cp -R fixtures/projects/existing-next/. "$app_dir/"
cd "$app_dir"

node --version
npm --version
export NEXT_TELEMETRY_DISABLED=1
npm ci --ignore-scripts --engine-strict --strict-peer-deps --no-audit --no-fund --registry=https://registry.npmjs.org
npm ls --depth=0
npm run typecheck
npm run build
npm run start -- --port 0
```

Dependency installation may contact the public npm registry. The production server binds only to `127.0.0.1`; port `0` requests an available port. Open the printed `Local` URL or use `curl` from a second terminal. `/` should return `200` with “Inventory catalog”, three product rows and “2 of 3 items at or below the reorder point”. `/not-in-the-catalog` should return `404`. Stop the server with Ctrl-C. Next generates `.next`, `next-env.d.ts` and the TypeScript build cache in the external copy; these are not baseline sources.

Optional registry advisory check from the external directory:

```sh
npm audit --audit-level=low --registry=https://registry.npmjs.org
```

## Recorded baseline verification

Verified in a fresh `/tmp` copy on macOS 27.2.1 (arm64), Node `24.22.3`, and npm `11.19.1`:

- The locked `npm ci` and `npm ls --depth=0` passed; no Frontspan package, executable, or configuration was present. `npm audit --audit-level=low` reported zero known vulnerabilities at verification time.
- `npm run typecheck` and `npm run build` passed. Next.js prerendered `/`.
- `npm run start -- --port 0` served `/` as HTML with status `200`; the catalog rows, stock labels and 2-of-3 summary were verified. The linked stylesheet returned `200`, and an unknown route returned `404`. The production process was stopped after the checks.
- The copied files, including `tsconfig.json` and `package-lock.json`, were byte-identical after the run. Lockfile SHA-256: `e8429be0c8c2d5de086b5e84df4c8bd9760e213840de997387a53b0284a8785d`.

Only this consumer baseline and host were exercised. Workspace checks, hosted CI and independent review were not run in this baseline-only pass.

## Integration boundary

Use the baseline commit for before/after comparisons of the app source, manifest scripts, dependency pins and npm lockfile. Actual Frontspan installation, configuration, refusal checks and the post-integration build are separate steps gated on [#105](https://github.com/1felek/frontspan/issues/105). This baseline makes no claim about those artifacts or broader compatibility.
