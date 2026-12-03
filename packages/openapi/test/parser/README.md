# #45 offline parser evaluation harness

Evaluation only. Run against Agent C's synthetic `fixtures/contracts` corpus, not arbitrary inputs. No workspace install, production adapter, graph resolver, or automatic package fallback.

## Reproduce

Use npm 11.19.1 on Node 24.22.3 for the isolated install. `comparator-manifest.json` and `comparator-lock.json` are copies for replay only, not workspace metadata. The corpus is C's published [#48 fixture tree at `19f5aaf520b6a4e4608c29d36046cb2af5bcc97f`](https://github.com/1felek/frontspan/tree/19f5aaf520b6a4e4608c29d36046cb2af5bcc97f/fixtures/contracts). Extract only `fixtures/contracts`, not selector code. The supervisor checks the exact lock bytes and all 16 fixture digests in `corpus.sha256` before running.

```sh
# From a clean checkout of the PR #50 head.
mkdir -p .cache/issue-45-published-corpus .cache/issue-45-published-replay
git fetch origin 19f5aaf520b6a4e4608c29d36046cb2af5bcc97f
git archive 19f5aaf520b6a4e4608c29d36046cb2af5bcc97f fixtures/contracts | tar -xf - -C .cache/issue-45-published-corpus
cp packages/openapi/test/parser/comparator-manifest.json .cache/issue-45-published-replay/package.json
cp packages/openapi/test/parser/comparator-lock.json .cache/issue-45-published-replay/package-lock.json
cd .cache/issue-45-published-replay
npm ci --ignore-scripts --no-audit --no-fund \
  --registry=https://registry.npmjs.org --cache=./npm-cache --fetch-retries=0 --fetch-timeout=12000
npm ls --all --json > npm-ls.json
cd ../..

# With Node 26.13.1 selected, link the existing workspace dependencies and build core.
pnpm install --frozen-lockfile
pnpm --filter @frontspan/core build

# Use each Node binary (adjust the paths for your Node installation).
NODE_DISABLE_COMPILE_CACHE=1 "$HOME/.nvm/versions/node/v24.22.3/bin/node" packages/openapi/test/parser/evaluate.mjs \
  .cache/issue-45-published-replay .cache/issue-45-published-corpus/fixtures/contracts \
  > .cache/issue-45-published-replay/node-24.22.3.json
NODE_DISABLE_COMPILE_CACHE=1 "$HOME/.nvm/versions/node/v26.13.1/bin/node" packages/openapi/test/parser/evaluate.mjs \
  .cache/issue-45-published-replay .cache/issue-45-published-corpus/fixtures/contracts \
  > .cache/issue-45-published-replay/node-26.13.1.json

cd .cache/issue-45-published-replay
node -e 'const assert = require("node:assert/strict"); const {node: a, ...x} = require("./node-24.22.3.json"); const {node: b, ...y} = require("./node-26.13.1.json"); assert.deepEqual(x, y); console.log(a, b, "reports equal except Node version")'
```

The CLI takes the isolated install directory and corpus root. The supervisor resolves `@frontspan/core/strict-json` through the Node-only package export and passes the resolved module location into the read-only child. JSON decoding has no fallback. The run used compiled core SHA-256 `75e4de70a4ccdb22ece59b35f9e60a9880fbfefee6fd1927f83c776faf561794`.

Each supervisor launches two fresh workers. The child runs under macOS `sandbox-exec` (network and writes denied), Node permissions (read allowlist, no child-process or native-addon grant), a stripped environment, a 15-second kill timeout, 128 MiB V8 old-space limit, and a 1 MiB output limit. This is not a bound on total RSS, a sandbox certification, or evidence of safe in-process execution. Validators get caller-preparsed clones, not raw text, filenames or URLs. Swagger Parser gets file, HTTP and external resolution, its four input parsers, input mutation and circular dereference disabled. It can still dereference acyclic in-document pointers on its clone. No forbidden-reference fixture was sent to any validator; resolver defaults were read from installed source, not exercised. Scalar `load` and external loader plugins were not called.

## Executed results

Both Node versions completed two fresh runs of all six catalog/order inputs (24 fixture executions total). The JSON/YAML pairs matched in full canonical input and candidate outcomes, retaining exact source versions `2.0`, `3.0.3` and `3.1.0`; raw digests differed. The common-subset projection (operations, parameter/body/response metadata, security and symbolic model links) matched across all six at SHA-256 `887014913cd4562ec36161385f7a4d70863fae1d0e884ce3fb8495c52031f685`. This projection is not production IR or evidence that arbitrary features survive conversion.

| Candidate/API                                   | Observed on the six bounded inputs                                                                                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scalar standalone `validate`                    | 6/6 accepted, with and without the bounded plain-record projection; 11 symbolic `$ref` entries retained per document. Reports dialect lines, not original patches.        |
| Scalar parser `validate`                        | 6/6 accepted; caller input unchanged for this corpus, but returned schema replaced symbolic references (`0` remaining, two observed cycle encounters in each graph walk). |
| Swagger Parser `parse`                          | 6/6 parsed unchanged, but this is not structural validation.                                                                                                              |
| Swagger Parser `validate` (configured as above) | 0/6 accepted: rejected circular references on each original corpus member. Acyclic probes did validate.                                                                   |

- Missing top-level version failed all comparators. For missing or numeric `info.version`, standalone Scalar rejected, whereas Scalar parser inserted `0.1.0` into the passed clone and passed. The import gate rejects these before a normal candidate call.
- The import gate rejects duplicate `operationId`, conflicting/missing versions, 3.2, unknown version lines, and unapproved document-level or embedded schema dialects. Both Scalars rejected the duplicate ID; Swagger structural validation passed it. Both Scalars accepted 3.2; Swagger did not. All comparators passed the two custom-dialect probes before policy. Both Scalars accepted the components-only 3.1 probe and synthetic `3.1.99`; Swagger rejected both. Acceptance of a selected line is not compatibility certification of future patches.
- Standalone Scalar accepted the broken internal ref and the fixture with a deferred `not` keyword; it is not a resolver or a check of representable schema features. Scalar parser and configured Swagger validation rejected the broken pointer. The evaluation gate stopped Agent C's direct Path Item `$ref` with a `parameters` sibling with `UNSUPPORTED_PATH_ITEM_REF_SIBLINGS` before calling any candidate. A ref-only Path Item and OAS 3.1 schema `$ref` with `minLength` passed the projected validator with symbolic refs intact. This is not a resolver or selection test.
- **Core representation compatibility:** standalone Scalar rejected the null-prototype multipart/binary and `tsv`/nullable documents with `a.valueOf is not a function`. A single bounded plain-record copy passed for each, without mutating the originals or losing values. An ordinary-key multipart control passed, but the analogous inputs with `valueOf` or `toString` as own data keys failed in both projected Scalar and configured Swagger validation. These names are valid data; they were preserved and the failures were not suppressed. Do not adopt Scalar based on the passing multipart controls alone.
- **Projection regressions:** `pnpm --filter @frontspan/openapi exec vitest run test/parser/projection.test.mjs test/parser/admission.test.mjs` passed 18 cases with no candidate install in the workspace. Tests cover property semantics and detached identity, `-0`, strict JSON and forbidden keys, shared/cyclic and exotic objects, unsupported Path Item cases, and single-call/fail-before-call behavior. Sandboxed candidate runs also confirmed that depth 64 and 100,000 nodes each allowed one validation call while depth 65 and 100,001 nodes allowed zero. Source and raw-byte digests are recorded separately.
- **OAS-02:** independent comparator calls mutated their private upgrade input for 3.1. `multi` retained `style: form, explode: true`; `tsv` lost its encoding in both upgrade targets. Swagger `file` became `type: string, format: binary` at 3.0.4; at 3.1.1 the multipart field kept only `contentMediaType`, while the binary response schema became `{}` and its media key remained `application/octet-stream`. The specific `x-nullable` string became `nullable: true` then `type: [string, "null"]`. These are observed transformations, not an approved normalization or assertions about every nullable/binary case. No rejected input is repaired and returned as import success.
- **YAML:** JS-YAML's defaults accepted the simple alias (shared identity), the >64 depth probe, literal `<<` and `.inf`, but rejected duplicates, the >100 depth probe, an explicit merge tag, an unknown tag and multiple documents. The bounded path uses `CORE_SCHEMA.withTags(realMapTag)`, `maxAliases: 0`, `maxDepth: 64`, `maxTotalMergeKeys: 0`, and `json: false`. Bounded mapping materialization rejects non-string keys before coercion, and admission independently checks finite values and literal `<<`. Unquoted `200` failed with `YAML_NON_STRING_KEY` while quoted `"200"` matched the equivalent JSON document. All negative probes were rejected. Core strict JSON rejected duplicate keys, overflow and depth 65; depth 64 passed.
- **Limits:** accepted at and rejected above the 1 MiB raw document, 8 MiB aggregate, 32 documents, 100,000 value nodes, 10,000 literal reference edges, and 64 direct `$ref` chain hops in bounded admission probes. The synthetic invalid document produced 300 Scalar diagnostics and still failed when reporting was capped at 256. The diagnostic cap is on returned entries, not validator allocation. Aggregate admission and conservative direct-chain probes do not establish #46 filesystem, target/type, schema/non-schema hop classification or graph guarantees.

The report JSON keeps raw and canonical digests, results, gates, observed candidate diagnostics, conversion projections, and the installed integrity/dependency inventory. Targeted ESLint and Prettier checks apply to the harness; this spike does not run the production workspace build or test suite.

## Installed graph evidence

`npm install` added 31 packages; `npm ls --all --json` exited zero. Installed manifests matched the isolated lock versions and license metadata; all 31 lock entries have SHA-512 integrity. This is metadata evidence, not a license or security audit. The isolated comparator lock SHA-256 is `3929d64ce291f6725cd2b775b5068cb9439d09b34149403aa2a4121b299feb0f`.

A second isolated install used only the two split-candidate roots: `npm install --save-exact --offline --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org --cache=../issue-45-parser-eval/npm-cache @scalar/openapi-validator@0.1.29 js-yaml@5.5.0`. `npm ls --all --json` passed. Its 18 root/subtree records matched the executed comparator lock by version, integrity, license and dependency edges. The two-root lock SHA-256 is `fa34361b410b6c92dcf4aba119a5a9406af68cc98d64204dacfeda486fef8bb5`.

- **Approved for bounded YAML decoding only:** `js-yaml@5.5.0` → `argparse@3.0.4`. The production decoder and its workspace lock change are not part of #45. This is neither structural-validator approval nor approval to merge an implementation head.
- **Not recommended for adoption:** `@scalar/openapi-validator@0.1.29`; its resolved closure was `@scalar/helpers@0.21.0`, `@scalar/json-schema-validator@0.1.28`, `@scalar/types@0.34.1`, `ajv@8.20.0`, `ajv-draft-04@1.0.0`, `ajv-formats@3.0.1`, `fast-deep-equal@3.1.3`, `fast-uri@3.1.9`, `json-schema-traverse@1.0.0`, `nanoid@6.0.2`, `require-from-string@2.0.2`, `tagged-tag@1.0.0`, `type-fest@5.10.0`, `yaml@2.9.1`, and `zod@4.6.7`.

Full executed comparator graph:

| Installed package                     | Version   | Manifest license   |
| ------------------------------------- | --------- | ------------------ |
| `@apidevtools/json-schema-ref-parser` | `16.1.1`  | MIT                |
| `@apidevtools/openapi-schemas`        | `2.1.0`   | MIT                |
| `@apidevtools/swagger-methods`        | `3.0.2`   | MIT                |
| `@apidevtools/swagger-parser`         | `13.1.0`  | MIT                |
| `@scalar/helpers`                     | `0.21.0`  | MIT                |
| `@scalar/json-magic`                  | `0.24.0`  | MIT                |
| `@scalar/json-schema-validator`       | `0.1.28`  | MIT                |
| `@scalar/openapi-parser`              | `0.29.31` | MIT                |
| `@scalar/openapi-types`               | `0.9.10`  | MIT                |
| `@scalar/openapi-upgrader`            | `0.5.4`   | MIT                |
| `@scalar/openapi-validator`           | `0.1.29`  | MIT                |
| `@scalar/types`                       | `0.34.1`  | MIT                |
| `@types/json-schema`                  | `7.0.15`  | MIT                |
| `ajv`                                 | `8.20.0`  | MIT                |
| `ajv-draft-04`                        | `1.0.0`   | MIT                |
| `ajv-formats`                         | `3.0.1`   | MIT                |
| `argparse`                            | `3.0.4`   | PSF-2.0            |
| `call-me-maybe`                       | `1.0.2`   | MIT                |
| `fast-deep-equal`                     | `3.1.3`   | MIT                |
| `fast-uri`                            | `3.1.9`   | BSD-3-Clause       |
| `js-yaml`                             | `5.5.0`   | MIT                |
| `json-schema-traverse`                | `1.0.0`   | MIT                |
| `nanoid`                              | `6.0.2`   | MIT                |
| `openapi-types`                       | `12.1.3`  | MIT                |
| `pathe`                               | `2.0.3`   | MIT                |
| `require-from-string`                 | `2.0.2`   | MIT                |
| `tagged-tag`                          | `1.0.0`   | MIT                |
| `type-fest`                           | `5.10.0`  | `(MIT OR CC0-1.0)` |
| `undici`                              | `8.14.0`  | MIT                |
| `yaml`                                | `2.9.1`   | ISC                |
| `zod`                                 | `4.6.7`   | MIT                |
