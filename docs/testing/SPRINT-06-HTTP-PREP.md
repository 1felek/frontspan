# Sprint 6 — HTTP artifact and runtime admission preparation

[#108](https://github.com/1felek/frontspan/issues/108), baseline `9bca12d89e8e32ab802d2b8d38999738cc2c61b3`. This is offline preparation, not application integration, distribution approval, or runtime admission. [#107](https://github.com/1felek/frontspan/issues/107) and independent runtime admission still gate integration under [#104](https://github.com/1felek/frontspan/issues/104).

## Verified: private HTTP archives and LICENSE regression

The license correction extends draft PR #114 from `ec3402b9265c4900647d96157da830d277526fe9`; the verified remote `main` was `060da84fc28f5aa9d728744d27f6ead7d9a13cc6`. The [package-local LICENSE](../../packages/http/LICENSE) follows [#105](https://github.com/1felek/frontspan/issues/105): it is a byte-for-byte copy of the [repository LICENSE](../../LICENSE) (SHA-256 `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`). Keep the files synchronized. No runtime, manifest, exports, dependencies, or CI policy changed.

The control and corrected archives were built on macOS arm64 with Node `26.13.1` and TypeScript `6.0.3` under `sandbox-exec -p '(version 1) (allow default) (deny network*)'`. Pack and install commands ran with network denied and lifecycle scripts disabled. The hashes identify these observed compressed bytes, not registry provenance or a cross-host reproducibility guarantee.

| Producer and variant                                 | Files / bytes | SHA-256                                                            |
| ---------------------------------------------------- | ------------: | ------------------------------------------------------------------ |
| npm `11.20.0`, control without package-local LICENSE |     8 / 8,022 | `a7002c480d211077e6cba9b5764fff6b0c455d3c81ec749523b4a3c7a11e2397` |
| npm `11.20.0`, corrected                             |    9 / 11,834 | `a16b967a4e9875d5b0fb4fb61ac4dcdebce6ca2673208ce1dc527a6a8848b094` |
| pnpm `11.29.0`, control and corrected                |    9 / 11,897 | `b41472da015beb2f93ba958842899ef9a871135d5e940b150405c0e75ee58866` |

The npm archive adds exactly `package/LICENSE`; every other member is byte-identical to control. The pnpm archive is byte-identical to control. Both corrected tarballs contain the canonical license, `README.md`, `package.json`, and `dist/{index,request,response}.{js,d.ts}`, with no `NOTICE`, bundled dependencies, tests, source maps, or native payload. The manifests match the private `@frontspan/http@0.0.0` [source manifest](../../packages/http/package.json) as JSON and declare no dependencies. The package exports only its ESM root; this is not licensing clearance for a separate generated consumer's dependencies (such as `zod/v4`).

Manual regression, after a frozen workspace install, with Node `26.13.1` and pnpm `11.29.0` on `PATH`:

```sh
pnpm exec tsc -p packages/http/tsconfig.json
node scripts/check-http-pack-license.mjs
```

The script reads actual tar members and compares the license bytes; it failed on npm before the package-local copy and passed for both producers after it. It is not wired into CI. For retained archives, run these from `packages/http`, with separate, empty pack destinations:

```sh
npm pack --offline --ignore-scripts --json --cache "$PACK_CACHE" --pack-destination "$NPM_ARCHIVES"
pnpm --config.ignore-scripts=true pack --json --pack-destination "$PNPM_ARCHIVES"
```

## Verified: external offline package consumption

**HTTP: 8/8 passed** for both corrected archives, installed with npm and pnpm `11.29.0` on Node `24.22.3` (npm `11.19.1`) and `26.13.1` (npm `11.20.0`). Each fresh project used a single `file:` dependency on the archive and had exactly one dependency leaf. Every installed file matched the tar member bytes. Both ESM root and deep-import/CommonJS refusal were checked. The earlier offline prep additionally checked strict TypeScript NodeNext and Bundler resolution and called the binder using an injected Fetch (typed success and wrong-shape `INVALID_RESPONSE`); that is prior evidence, not a live target test or a new app handoff.

In each fresh standalone consumer (add `"packageManager": "pnpm@11.29.0"` and a local `pnpm-workspace.yaml` with `packages: []` for the pnpm runs):

```sh
npm install --offline --ignore-scripts --no-audit --no-fund --engine-strict --cache cache
npm ls --all --json --offline
# Or, in a separate fresh project:
pnpm --config.engine-strict=true install --offline --ignore-scripts --no-frozen-lockfile --store-dir store
pnpm list --depth Infinity --json
```

**CLI: 4/4 passed** separately on the verified `060da84fc28f5aa9d728744d27f6ead7d9a13cc6` base, which includes the landed [#105 smoke and expectations](https://github.com/1felek/frontspan/blob/71ef6fdb9e899876e5824f7fce588d3c2e8b57db/docs/testing/SPRINT-06-PACKAGES.md). After `pnpm build --force`, `node scripts/smoke-consumer.mjs` ran on both Node pins with both package managers. The CLI resolved exactly Core `0.0.0` and Commander `15.1.0`, neither with further edges. The Core/CLI/Commander archive SHA-256 values matched #105 on both pins: `5a1de2ac6bba12f55dd004ae5c5013fb6cb4a7765d7fae0eaba3d1d7ca2aab75`, `ebd6d23b7f9ef3ccdb126b348ff07858b1fdb05a616db0aac4378ea5f26e2494`, and `46e09905631bdf48e25da1840bb815773cd5d95a3708fab35a31cf4cab6065d7`, respectively.

These checks do not designate an approved production producer, establish an authorized target, or demonstrate a production app call or browser bundle. No target DNS, request, deployment, provisioning, or publication was performed.

## Proposed: one controlled public-direct GET, conditional on approvals

Use one read-only, anonymous synthetic GET with one declared JSON `200` and a small, precisely representable public response (for example, an ID and display label). Prefer no query or request body and no declared success response headers; no auth, projection, proxy, retries, or sensitive fields. No real hostname or route is selected. The prior issue evidence uses reserved example names as notation only. The landed #106 app evidence is loopback-only, and the #107 evidence is read-only feasibility, not an approved production handoff. Reviewed materials do not establish a real operator-controlled HTTPS target or a controlled HTTPS preview origin. The production-build acceptance would use the approved public HTTPS target directly from the approved browser origin and exercise generated validators, not an injected Fetch, localhost substitute, test-only admission, or server-side proxy. A controlled synthetic service should be able to return a conforming body, a wrong-shape body, a delayed body, and a fixed HTTP error for the same admitted operation, under an independently reviewed test arrangement; there must be no caller-controlled target or credentials. Keep fixtures and resulting logs free of real data.

1. **Operation authority:** Obtain the immutable #107 artifact and ownership handoff, including exact source/selection and generated bytes for the validated binder, schemas and types. Record the existing accepted source of the current policy and the affirmative decision for this endpoint. Match the policy ref and digest, planner input digest, semantic operation digest, resource and operation IDs, exact `GET` path template, independently verified explicit Swagger `basePath: "/"`, `public-direct`, and `input-and-json-data` per the [admission contract](../../packages/codegen/src/services/admission.ts#L13). Validate the supported source/exposed shape before generation; absence of Swagger security is necessary but is not permission. Neither fixture authority, imported documents, editable config, hashes alone nor prior offline Sync apply can grant execution authority. No existing pilot authority was identified in the baseline review; if there is none, stop rather than supplying one here.
2. **Target authorization:** Separately record maintainer and existing target-owner authorization for the exact effective `https` scheme, hostname, port, admitted path/template and method, approved app origin/environment, and permitted synthetic response scenarios. Require existing trusted HTTPS/TLS and deployment/network controls, public browser reachability and explicitly approved CORS behavior, upstream access enforcement and confirmation of no side effects or credential requirements. Use a fixed app-owned binding independent of Swagger and caller input. Follow [ADR-019](../decisions/ADR-019-http-query-security-v1.md) and the [destination and trust boundaries](../specifications/PROXY-GOVERNANCE-V1.md); origin syntax validation is not authorization or connection-bound enforcement. Stop if the target does not meet existing controls or would require new trust, provisioning, proxying, auth, or a policy exception. No target authorization was identified or exercised in this preparation.
3. **Production verification after admission:** Use the reviewed, packed dependency set and exact #107 handoff in the external Next.js 16 App Router application. Build and run `next build` / `next start`; inspect client graphs, emitted chunks and serialized payloads for absence of importer, Codegen, writer, server-only modules, private configuration, credentials and secrets. Check typed success; malformed data rejection; pre-abort without dispatch and cancellation during body reading; normalized HTTP/network errors, status and `retryable: false`; and absence of upstream text, credential forwarding, redirect following and retries. Keep offline controls distinct from this production evidence. Record exact artifacts, commands, redacted evidence, required CI and independent non-author security/runtime review on the exact head, with explicit maintainer approval before merge and an immutable handoff to [#109](https://github.com/1felek/frontspan/issues/109).
