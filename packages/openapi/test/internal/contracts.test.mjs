import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "vitest";
import {
  operationIdentity,
  schemaIdentity,
} from "../../src/internal/contracts.ts";
import { resolvedExample, selectionExample } from "./resolved-input.fixture.ts";

test("the synthetic handoff has raw digests and finite resolvable edges", () => {
  const { dialect, documents, refs, rootDocumentId } = resolvedExample;
  assert.equal(documents[rootDocumentId].json.openapi, dialect);
  assert.deepEqual(
    JSON.parse(JSON.stringify(resolvedExample)),
    resolvedExample,
  );
  for (const { json, rawDigest } of Object.values(documents)) {
    const hex = createHash("sha256").update(JSON.stringify(json)).digest("hex");
    assert.equal(rawDigest, `sha256:${hex}`);
  }
  const at = (doc, pointer) =>
    pointer === ""
      ? doc
      : pointer
          .slice(1)
          .split("/")
          .reduce((node, token) => {
            return node[token.replaceAll("~1", "/").replaceAll("~0", "~")];
          }, doc);
  for (const edge of refs) {
    assert.equal(
      typeof at(documents[edge.fromDocumentId].json, edge.fromPointer),
      "string",
    );
    assert.equal(
      at(documents[edge.toDocumentId].json, edge.toPointer).type,
      "object",
    );
  }
  assert.equal(refs[1].fromDocumentId, refs[1].toDocumentId);
  assert.equal(refs[1].toPointer, refs[0].toPointer);
});

test("source identity uses exact tuples, not authored or upstream operation IDs", () => {
  const [{ id, resourceId, source }] = selectionExample;
  const operation = operationIdentity(resourceId, source.method, source.path);
  assert.equal(operation, '["catalog","GET","/products/{id}"]');
  assert.notEqual(operation, id);
  assert.notEqual(
    operation,
    operationIdentity(resourceId, "GET", "/Products/{id}"),
  );
  assert.equal(
    schemaIdentity(resourceId, "models.json", "/$defs/Product~1Record"),
    '["catalog","models.json","/$defs/Product~1Record"]',
  );
  assert.notEqual(
    schemaIdentity(resourceId, "models.json", "/$defs/Product~1Record"),
    schemaIdentity("other-resource", "models.json", "/$defs/Product~1Record"),
  );
});
