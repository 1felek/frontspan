# Sprint 6 — HTTP artifact and runtime admission preparation

[#108](https://github.com/1felek/frontspan/issues/108), baseline `9bca12d89e8e32ab802d2b8d38999738cc2c61b3`. This is offline preparation, not application integration, distribution approval, or runtime admission. [#107](https://github.com/1felek/frontspan/issues/107) and independent runtime admission still gate integration under [#104](https://github.com/1felek/frontspan/issues/104).

## Observed: actual private archives

Built unmodified HTTP sources on macOS 27.2.1 arm64 with Node `26.13.1` and the already installed TypeScript `6.0.3`. Build, packing, offline installation and probes ran under `sandbox-exec -p '(version 1) (allow default) (deny network*)'`. The two archives were produced from the same build, with scripts disabled while packing. These SHA-256 values identify the observed archive bytes; they are not registry provenance or a reproducible-build claim.

| Producer       | Files / archive bytes | SHA-256                                                            | License text                                       |
| -------------- | --------------------- | ------------------------------------------------------------------ | -------------------------------------------------- |
| npm `11.20.0`  | 8 / 8,022             | `a7002c480d211077e6cba9b5764fff6b0c455d3c81ec749523b4a3c7a11e2397` | No `LICENSE` or `NOTICE`; comparison only          |
| pnpm `11.29.0` | 9 / 11,897            | `b41472da015beb2f93ba958842899ef9a871135d5e940b150405c0e75ee58866` | Exact repository Apache-2.0 `LICENSE`; no `NOTICE` |

The common members are `README.md`, `package.json`, and `dist/{index,request,response}.{js,d.ts}`. Common members are byte-identical except for JSON-equivalent manifests, which match the [source manifest](../../packages/http/package.json). The pnpm archive's `LICENSE` matches the [tracked root file](../../LICENSE) (SHA-256 `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`). There is no tracked `NOTICE` at the baseline and no bundled dependency, source/test tree, source map, or native payload in either archive. This inventory is not license clearance for the separate generated consumer dependency graph. The npm omission remains unfixed. An initial comparison with the host shim's fallback pnpm `10.32.1` also produced a license-bearing archive even though that version's JSON pack list omitted the license; the table and acceptance matrix below use the actual pinned producer and actual tar members.

Both manifests remain private `@frontspan/http@0.0.0`. No dependency, optional dependency, peer, or bundled dependency is declared. The built entry imports only its two relative JS modules. The only runtime package export is the ESM root `bindDirectOperation`; its root declaration exposes that overload set and `ApiResponse`, `ApiError`, and `RequestOptions`. The presence of internal JS and declarations in the archive does not export them. The archive does not contain the generated binder or Zod: emitted schemas import `zod/v4` separately, and their installed graph must be checked with the eventual [#107](https://github.com/1felek/frontspan/issues/107) handoff.

## Observed: external offline consumption

**8/8 passed:** both producer archives, each installed with npm and pnpm `11.29.0` on Node `24.22.3` (npm `11.19.1`) and `26.13.1` (npm `11.20.0`). Each fresh external directory installed exactly one dependency leaf via `file:` and matched every installed package file to the tarball bytes. ESM root import exposed exactly one runtime symbol; the tested deep import and CommonJS root failed with `ERR_PACKAGE_PATH_NOT_EXPORTED`. Strict TypeScript `6.0.3` NodeNext emit and Bundler no-emit checks resolved the root declarations and required the deep-import type error. The emitted probe ran via `node --no-strip-types`: an injected Fetch returned a typed success, then JSON of the wrong shape rejected as `INVALID_RESPONSE` with status `200` and `retryable: false`. The probe checked the fixed request controls and replaced global Fetch with a throwing function. No request reached a runtime target.

Reproduction commands (use the pinned executables directly, separate pack destinations, and the network-denial profile above for each command):

```sh
# From the baseline worktree, with the already installed pinned compiler.
node <typescript-bin>/tsc -p packages/http/tsconfig.json
# From packages/http on Node 26.13.1.
npm pack --offline --ignore-scripts --json --cache <pack-cache> --pack-destination <npm-archives>
pnpm --config.ignore-scripts=true pack --json --pack-destination <pnpm-archives>
# Each external ESM project has only @frontspan/http as a local file: archive dependency.
npm install --offline --ignore-scripts --no-audit --no-fund --engine-strict --cache cache
npm ls --all --json
# Or, in a separate fresh project:
pnpm --config.engine-strict=true install --offline --ignore-scripts --no-frozen-lockfile --store-dir store
pnpm list --depth Infinity --json
# In each installed consumer, using the external pinned compiler:
node <typescript-bin>/tsc --strict --exactOptionalPropertyTypes --target ES2024 --skipLibCheck false --module NodeNext --outDir out probe.ts
node <typescript-bin>/tsc --strict --exactOptionalPropertyTypes --target ES2024 --skipLibCheck false --module ESNext --moduleResolution Bundler --noEmit probe.ts
node --no-strip-types out/probe.js
```

This establishes an offline install and private root call from real archives, not a supported pilot installation yet. Recommend reviewing the license-bearing pinned pnpm producer path for private pilot use, subject to artifact and licensing approval, rather than treating the npm archive as acceptable or changing packaging under this prep. No Next.js build, browser bundle, eligible app-generated service, actual target, hosted CI, publication, or release was exercised.

## Proposed: one controlled public-direct GET, conditional on approvals

Use one read-only, anonymous synthetic GET with one declared JSON `200` and a small, precisely representable public response (for example, an ID and display label). Prefer no query or request body and no declared success response headers; no auth, projection, proxy, retries, or sensitive fields. No hostname or route is selected here. The production-build acceptance would use the approved public HTTPS target directly from the approved browser origin and exercise generated validators, not an injected Fetch, localhost substitute, test-only admission, or server-side proxy. A controlled synthetic service should be able to return a conforming body, a wrong-shape body, a delayed body, and a fixed HTTP error for the same admitted operation, under an independently reviewed test arrangement; there must be no caller-controlled target or credentials. Keep fixtures and resulting logs free of real data.

1. **Operation authority:** Obtain the immutable #107 artifact and ownership handoff, including exact source/selection and generated bytes for the validated binder, schemas and types. Record the existing accepted source of the current policy and the affirmative decision for this endpoint. Match the policy ref and digest, planner input digest, semantic operation digest, resource and operation IDs, exact `GET` path template, independently verified explicit Swagger `basePath: "/"`, `public-direct`, and `input-and-json-data` per the [admission contract](../../packages/codegen/src/services/admission.ts#L13). Validate the supported source/exposed shape before generation; absence of Swagger security is necessary but is not permission. Neither fixture authority, imported documents, editable config, hashes alone nor prior offline Sync apply can grant execution authority. No existing pilot authority was identified in the baseline review; if there is none, stop rather than supplying one here.
2. **Target authorization:** Separately record maintainer and existing target-owner authorization for the exact effective `https` scheme, hostname, port, admitted path/template and method, approved app origin/environment, and permitted synthetic response scenarios. Require existing trusted HTTPS/TLS and deployment/network controls, public browser reachability and explicitly approved CORS behavior, upstream access enforcement and confirmation of no side effects or credential requirements. Use a fixed app-owned binding independent of Swagger and caller input. Follow [ADR-019](../decisions/ADR-019-http-query-security-v1.md) and the [destination and trust boundaries](../specifications/PROXY-GOVERNANCE-V1.md); origin syntax validation is not authorization or connection-bound enforcement. Stop if the target does not meet existing controls or would require new trust, provisioning, proxying, auth, or a policy exception. No target authorization was identified or exercised in this preparation.
3. **Production verification after admission:** Use the reviewed, packed dependency set and exact #107 handoff in the external Next.js 16 App Router application. Build and run `next build` / `next start`; inspect client graphs, emitted chunks and serialized payloads for absence of importer, Codegen, writer, server-only modules, private configuration, credentials and secrets. Check typed success; malformed data rejection; pre-abort without dispatch and cancellation during body reading; normalized HTTP/network errors, status and `retryable: false`; and absence of upstream text, credential forwarding, redirect following and retries. Keep offline controls distinct from this production evidence. Record exact artifacts, commands, redacted evidence, required CI and independent non-author security/runtime review on the exact head, with explicit maintainer approval before merge and an immutable handoff to [#109](https://github.com/1felek/frontspan/issues/109).
