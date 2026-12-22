# #116 — isolated Swagger 2.0 candidate

Status: experimental evidence, not a production adoption decision. Neither the existing Hyperjump worker nor its packaging/license hold is changed. This prototype is not a production entry point, fallback, new supported dialect, or reason to remove a check.

## Candidate

- `jsonschema@1.5.0`, MIT, zero runtime dependencies; archive SHA-512 integrity `sha512-K+A9hhqbn0f3pJX17Q/7H6yQfD/5OXgdrR5UE12gMXCiN9D5Xq2o5mddV2QEcX/bjla99ASsAAQUyMCCRWAEhw==`. The candidate checks all ten extracted file digests.
- Unchanged Swagger 2.0 artifact already in the repository, and the exact official Draft 4 meta-schema downloaded for research only. Do not redistribute the latter before reviewing its specific provenance and applicable notices.
- Reject unknown assertion formats, validate the trusted Swagger schema against the local meta-schema, and use explicit per-validator assertions for URI, email, regex, and JSON structural equality. No package patch or mutation of global validator prototypes. `definitions` is recognized as a schema-location keyword, not an instance assertion; the engine still indexes the definitions.
- The default validator accepts malformed percent encodings, raw braces and invalid URI characters. It also falsely rejects distinct JSON arrays and objects depending on their ordering (e.g. `[{}, []]` in a Swagger definition's enum). The own-key canonical equality prototype preserves both distinctions and true duplicate rejection. The format functions are based on RFC 3986 and ASCII SMTP mailbox syntax (RFC 5321); tested behavior is not a comprehensive standards conformance claim or any authorization to open a URL.

## Reproduce

Outside the workspace, pre-stage the exact npm tarball without lifecycle scripts, unpack it into an isolated directory, download the official Draft 4 meta-schema from https://json-schema.org/draft-04/schema, and check out [JSON Schema Test Suite revision 245a45a](https://github.com/json-schema-org/JSON-Schema-Test-Suite/tree/245a45abc90190c0bff04d97e6d2b541b4bb9f12). The harness verifies the two format test files and all schema/engine bytes before import. Only synthetic, pinned fixtures may be used.

From the root of the checkout, build the existing core package with the repository-pinned Node and TypeScript toolchain (`pnpm --filter @frontspan/core build` after the frozen workspace install). The runner resolves its public Node-only `@frontspan/core/strict-json` export, rather than importing TypeScript source. Use absolute pre-staged paths:

```sh
# Set PACKAGE to the extracted package directory, META to the local schema file,
# and SUITE to the pinned test-suite checkout.
node --permission --no-addons --no-global-search-paths --max-old-space-size=128 \
  --allow-fs-read="$PWD" --allow-fs-read="$PACKAGE" \
  --allow-fs-read="$META" --allow-fs-read="$SUITE" \
  docs/research/jsonschema-candidate.mjs \
  "$PACKAGE" "$META" "$SUITE" cases
```

The research runner can be executed with `3200-valid`, `1200-invalid`, `4000-unique` or `4000-dupe` instead of `cases`. Use a fresh subprocess with an external 15-second kill timeout and the same 128 MiB old-space limit for each. The broad checkout read grant above is for research only, not the production worker's narrow allowlist.

## Results and limits

Initial Linux x86-64, Node 24.24.0 (not an approved production pin):

- Stock candidate: 40/40 original smoke checks, but 8/14 extended controls, false URI accepts. A separate broader Draft 4 suite run found additional false rejects of legal quoted email/local parts and URI accepts, as well as relative reference exceptions when no absolute base was supplied. The stock candidate is not suitable.
- Prototype: 856/856 synthetic Swagger assertions on ordinary and frozen strict-parser data: all nine URI/email schema sites, positive and negative format cases, regex, uniqueness/equality, original Swagger fixtures, unsupported dialect fixtures, structural negatives. Both missing trusted remote/file references threw without a loader.
- Additional isolated Draft 4 suite experiment with explicit absolute base matched 1432/1432 executions across ordinary and null-prototype records, excluding `refRemote.json`, infinite-loop tests, and optional formats outside URI/email. This experiment allowed the engine's other format validators for unrelated tests; the Swagger prototype does not allow unknown formats. It is not a general engine certification.
- 3,200 valid operations (1,021,850 raw bytes) accepted in approximately 2.34 seconds; 1,200 malformed operations rejected in approximately 1.16 seconds; both 4,000-object uniqueness controls passed in approximately 0.14 seconds. Fresh Linux children, Node permissions and 128 MiB V8 old-space, 15-second timeout. Not a total RSS or CPU guarantee.

Follow-up Linux x86-64 with exact Node 24.22.3 and 26.13.1 and the existing core built by TypeScript 6.0.3:

- Compiled core strict JSON SHA-256 `75e4de70a4ccdb22ece59b35f9e60a9880fbfefee6fd1927f83c776faf561794`, matching the prior #45 research build. No change to the core parser.
- Both runtimes: 856/856 assertions; two missing trusted schema refs rejected; all four workload controls matched expected verdicts with the same 15-second/128 MiB V8-old-space bounds. 3,200 valid operations took approximately 2.22 s on Node 24 and 1.96 s on Node 26. This is Linux replay, not real macOS worker composition.
- Native Bootstrap CI for the initial #117 head `3bcc089244644189ed2ff69ad67f2d480979ca72` succeeded on all four jobs (workspace, both consumer pins, required aggregate; [run 51090261980](https://github.com/1felek/frontspan/actions/runs/51090261980)). The new candidate runner is not part of native CI.

### Draft 4 artifact provenance

The live downloaded Draft 4 meta-schema is byte-identical to the project’s [pinned 2017 source](https://github.com/json-schema-org/json-schema-spec/blob/dba92b702c94858162f653590230e7573c8b7dd0/schema.json), SHA-256 `e1489d0b4755f02793302591d3fcb8f07b6893a82a94f24895f8e4edf11b82e2`. The [website's pinned symlink](https://github.com/json-schema-org/website/blob/d5f25266df63323429260b704ce3c2ebd49ff1bc/public/draft-04/schema) points to the `_includes/draft-04` submodule at that commit. This establishes source identity, including the post-submission 2017 [bugfix delta](https://github.com/json-schema-org/json-schema-spec/commit/4be0cbff74081e4b9f8ab4a177e75d36ab789c2c); that historical tree itself has no LICENSE. Upstream [#1160](https://github.com/json-schema-org/json-schema-spec/issues/1160) records the foundation counsel's guidance and [merged #1255](https://github.com/json-schema-org/json-schema-spec/pull/1255) explicitly clarifies historical BSD/AFL contributions as BSD-3-Clause or AFL-3.0, following contributor outreach. The [website LICENSE](https://github.com/json-schema-org/website/blob/d5f25266df63323429260b704ce3c2ebd49ff1bc/LICENSE) contains the same project license text. This is strong provenance and historical-license evidence, not independent legal clearance of the exact historical submodule, nor resolution of Hyperjump's additional inherited/modified assets. Do not package the file pending exact review and notice disposition.

### Composed resolver and selected IR research

The research runner also exercises the real built `resolveOffline` trusted test seam with the candidate as its explicit original-document validator and `swaggerOnly=true`. It does not modify `importSwaggerOffline`, substitute a validator in production, or emulate the macOS supervisor. Build the existing core and OpenAPI packages with the locked workspace toolchain before running. Prepare only synthetic inputs in a new directory outside the workspace:

```sh
node docs/research/jsonschema-compose-fixtures.mjs "$FIXTURES"
node --permission --no-addons --no-global-search-paths --max-old-space-size=128 \
  --allow-fs-read="$PWD" --allow-fs-read="$PACKAGE" \
  --allow-fs-read="$META" --allow-fs-read="$SUITE" \
  --allow-fs-read="$FIXTURES" docs/research/jsonschema-candidate.mjs \
  "$PACKAGE" "$META" "$SUITE" compose "$FIXTURES"
```

On Linux Node 24.22.3 and 26.13.1, using the existing core and OpenAPI packages built by TypeScript 6.0.3 and exact approved js-yaml 5.5.0 / argparse 3.0.4, 14/14 resolver scenarios matched their expected status and validation call counts on each runtime. Valid local/fragment/full-document references and valid YAML succeeded. Remote, ungranted, malformed and dangling references, unsupported dialects and invalid original/full referenced documents failed closed. Monitored denied target paths were not accessed by the resolver, and original validation ran before reference traversal. Real normalizer + selection on the catalog JSON and YAML inputs each produced deterministic, exactly two selected endpoint graphs across repeated runs; a nonexistent selection failed with `IR_OPERATION_NOT_FOUND`. The unchanged production entry on Linux remained `OAS_VALIDATOR_UNAVAILABLE` before source access. This is an in-process research composition under Node permissions, with externally staged synthetic files; it is not a macOS sandbox certification, an authority to change the production worker, or a network isolation guarantee.

### Additional-property inheritance regression

The previous candidate at `c126ee2` had a further **false-accept** defect: the engine's `testAdditionalProperty` reads `schema.properties[property]` without checking ownership. On both supported Linux Node pins, seven inherited Object.prototype names (including `toString`, `valueOf`, and `hasOwnProperty`) were erroneously accepted at each of four closed Swagger object locations: root, info, contact and operation (28 false accepts). The real strict parser already rejects `constructor` and `__proto__`, but intentionally permits the other names, including as legal authored property names. Rejecting these names throughout authored documents is not an acceptable fix.

The experimental correction uses null-prototype maps only for the hash-verified trusted schemas' `properties` dictionaries, walking official Draft 4 subschema positions. It asserts unchanged serialized schema content and leaves the verified source bytes, authored parser/objects, schema semantics, global prototypes and engine source untouched. Converting every trusted schema object to null-prototype was tested and rejected: the engine threw in `testType` on valid operation input. In the targeted regression mode `own-property`, both exact Linux Node runtimes correctly reject closed-object inherited names, allow vendor extensions and legal schema-valued map names, reject invalid schema-valued map entries and retain the decoder's forbidden-key checks. This is research, not an independent security certification. Re-run the existing `cases`, `compose` and four workload modes after the correction; actual macOS isolation is still unverified.

Remaining gates: verify exact supported macOS/Node 24.22.3 and 26.13.1 with full real production-style worker supervisor and decoder; review of composed research evidence and correctness (including RFC edge cases and resource limits), production-style bounded resolver and selected-IR integration; complete exact artifact license/provenance and notices; explicit approval of a separately reviewed ADR and implementation head. No release, CI change, package substitution, or closure of #107/#113 based on this research.

Sources: [jsonschema](https://github.com/tdegrunt/jsonschema), [RFC 3986](https://www.rfc-editor.org/rfc/rfc3986.html), [RFC 5321](https://www.rfc-editor.org/rfc/rfc5321.html), [prior #51 evidence](https://github.com/1felek/frontspan/issues/51#issuecomment-7392561230).
