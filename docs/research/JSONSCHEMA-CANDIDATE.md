# #116 — isolated Swagger 2.0 candidate

Status: experimental evidence, not a production adoption decision. Neither the existing Hyperjump worker nor its packaging/license hold is changed. This prototype is not a production entry point, fallback, new supported dialect, or reason to remove a check.

## Candidate

- `jsonschema@1.5.0`, MIT, zero runtime dependencies; archive SHA-512 integrity `sha512-K+A9hhqbn0f3pJX17Q/7H6yQfD/5OXgdrR5UE12gMXCiN9D5Xq2o5mddV2QEcX/bjla99ASsAAQUyMCCRWAEhw==`. The candidate checks all ten extracted file digests.
- Unchanged Swagger 2.0 artifact already in the repository, and the exact official Draft 4 meta-schema downloaded for research only. Do not redistribute the latter before reviewing its specific provenance and applicable notices.
- Reject unknown assertion formats, validate the trusted Swagger schema against the local meta-schema, and use explicit per-validator assertions for URI, email, regex, and JSON structural equality. No package patch or mutation of global validator prototypes. `definitions` is recognized as a schema-location keyword, not an instance assertion; the engine still indexes the definitions.
- The default validator accepts malformed percent encodings, raw braces and invalid URI characters. It also falsely rejects distinct JSON arrays and objects depending on their ordering (e.g. `[{}, []]` in a Swagger definition's enum). The own-key canonical equality prototype preserves both distinctions and true duplicate rejection. The format functions are based on RFC 3986 and ASCII SMTP mailbox syntax (RFC 5321); tested behavior is not a comprehensive standards conformance claim or any authorization to open a URL.

## Reproduce

Outside the workspace, pre-stage the exact npm tarball without lifecycle scripts, unpack it into an isolated directory, download the official Draft 4 meta-schema from https://json-schema.org/draft-04/schema, and check out [JSON Schema Test Suite revision 245a45a](https://github.com/json-schema-org/JSON-Schema-Test-Suite/tree/245a45abc90190c0bff04d97e6d2b541b4bb9f12). The harness verifies the two format test files and all schema/engine bytes before import. Only synthetic, pinned fixtures may be used.

From the root of the checkout, using absolute pre-staged paths:

```sh
# Set PACKAGE to the extracted package directory, META to the local schema file,
# and SUITE to the pinned test-suite checkout.
node --permission --no-addons --no-global-search-paths --max-old-space-size=128 \
  --allow-fs-read="$PWD" --allow-fs-read="$PACKAGE" \
  --allow-fs-read="$META" --allow-fs-read="$SUITE" \
  --experimental-transform-types docs/research/jsonschema-candidate.mjs \
  "$PACKAGE" "$META" "$SUITE" cases
```

The research runner can be executed with `3200-valid`, `1200-invalid`, `4000-unique` or `4000-dupe` instead of `cases`. Use a fresh subprocess with an external 15-second kill timeout and the same 128 MiB old-space limit for each. The broad checkout read grant above is for research only, not the production worker's narrow allowlist.

## Results and limits

Initial Linux x86-64, Node 24.24.0 (not an approved production pin):

- Stock candidate: 40/40 original smoke checks, but 8/14 extended controls, false URI accepts. A separate broader Draft 4 suite run found additional false rejects of legal quoted email/local parts and URI accepts, as well as relative reference exceptions when no absolute base was supplied. The stock candidate is not suitable.
- Prototype: 856/856 synthetic Swagger assertions on ordinary and frozen strict-parser data: all nine URI/email schema sites, positive and negative format cases, regex, uniqueness/equality, original Swagger fixtures, unsupported dialect fixtures, structural negatives. Both missing trusted remote/file references threw without a loader.
- Additional isolated Draft 4 suite experiment with explicit absolute base matched 1432/1432 executions across ordinary and null-prototype records, excluding `refRemote.json`, infinite-loop tests, and optional formats outside URI/email. This experiment allowed the engine's other format validators for unrelated tests; the Swagger prototype does not allow unknown formats. It is not a general engine certification.
- 3,200 valid operations (1,021,850 raw bytes) accepted in approximately 2.34 seconds; 1,200 malformed operations rejected in approximately 1.16 seconds; both 4,000-object uniqueness controls passed in approximately 0.14 seconds. Fresh Linux children, Node permissions and 128 MiB V8 old-space, 15-second timeout. Not a total RSS or CPU guarantee.

Remaining gates: compare exact supported macOS/Node 24.22.3 and 26.13.1 with full real worker supervisor and decoder; independent review of correctness (including RFC edge cases and resource limits), actual bounded resolver and selected-IR integration; complete exact artifact license/provenance and notices; explicit approval of a separately reviewed ADR and implementation head. No release, CI change, package substitution, or closure of #107/#113 based on this research.

Sources: [jsonschema](https://github.com/tdegrunt/jsonschema), [RFC 3986](https://www.rfc-editor.org/rfc/rfc3986.html), [RFC 5321](https://www.rfc-editor.org/rfc/rfc5321.html), [prior #51 evidence](https://github.com/1felek/frontspan/issues/51#issuecomment-7392561230).
