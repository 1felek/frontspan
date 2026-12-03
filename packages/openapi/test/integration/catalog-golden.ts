import type { ContractIR, SchemaNode } from "@frontspan/core";
import { expect } from "vitest";
import golden from "../../../../fixtures/expected/ir/catalog-order.selection.json" with { type: "json" };
import type { ResolvedInput } from "../../src/internal/contracts.js";

function schemaEdges(node: SchemaNode) {
  return [
    ...Object.values(node.properties ?? {}),
    ...Object.values(node.discriminator?.mapping ?? {}),
    ...(node.prefixItems ?? []),
    ...(node.allOf ?? []),
    ...(node.anyOf ?? []),
    ...(node.oneOf ?? []),
    ...(node.ref === undefined ? [] : [node.ref]),
    ...(node.items === undefined ? [] : [node.items]),
    ...(typeof node.additionalProperties === "boolean" ||
    node.additionalProperties === undefined
      ? []
      : [node.additionalProperties]),
  ];
}

export function expectCatalogSelection({
  input,
  ir,
}: {
  input: ResolvedInput;
  ir: ContractIR;
}) {
  const { resourceId } = golden;
  // Real config authors use lowercase kebab-case slugs in endpoint IDs.
  const selected = golden.selected.map((row) => ({
    ...row,
    id: row.id === "catalog.getItem" ? "catalog.get-item" : row.id,
  }));
  const { rootDocumentId: documentId, dialect: sourceVersion } = input;
  const sourceOrigin = { resourceId, documentId, sourceVersion };
  const operationId = (method: string, path: string) =>
    JSON.stringify([resourceId, method, path]);
  const escapePointer = (token: string) =>
    token.replaceAll("~", "~0").replaceAll("/", "~1");

  expect(input.resourceId).toBe(resourceId);
  expect(sourceVersion).toBe("2.0");
  const { rawDigest } = input.documents[documentId];
  expect(rawDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(ir.irVersion).toBe(1);
  expect(Object.keys(ir.sources)).toEqual([resourceId]);
  const source = ir.sources[resourceId];
  expect(source).toMatchObject({
    id: resourceId,
    resourceId,
    kind: "openapi",
    version: sourceVersion,
    documentDigest: rawDigest,
  });
  expect(Object.keys(ir.endpoints).sort()).toEqual(
    selected.map(({ id }) => id).sort(),
  );
  expect(Object.keys(source.operations).sort()).toEqual(
    selected.map(({ method, path }) => operationId(method, path)).sort(),
  );
  for (const { method, path } of golden.unselected) {
    expect(Object.hasOwn(source.operations, operationId(method, path))).toBe(
      false,
    );
  }

  const wireRoots: (string | undefined)[] = [];
  for (const row of selected) {
    const endpoint = ir.endpoints[row.id];
    const id = operationId(row.method, row.path);
    const operation = source.operations[id];
    expect(endpoint.id).toBe(row.id);
    expect(endpoint.source).toEqual({ resourceId, operationId: id });
    expect(operation).toMatchObject({
      id,
      method: row.method,
      path: row.path,
      operationId: row.originalOperationId,
    });
    expect(operation.origin).toEqual({
      ...sourceOrigin,
      pointer: `/paths/${escapePointer(row.path)}/${row.method.toLowerCase()}`,
    });
    expect(operation.security).toEqual(row.security);
    for (const alternative of row.security) {
      for (const scheme of Object.keys(alternative)) {
        expect(Object.hasOwn(source.securitySchemes, scheme)).toBe(true);
      }
    }

    expect(endpoint.parameters.map(({ name }) => name)).toEqual(row.parameters);
    expect(endpoint.parameters).toEqual(operation.parameters);
    expect(endpoint.success.map(({ status }) => status)).toEqual(row.success);
    expect(endpoint.errors.map(({ status }) => status)).toEqual(row.errors);
    const responses = [...endpoint.success, ...endpoint.errors];
    expect(responses).toEqual(operation.responses);
    expect(
      endpoint.success.flatMap(({ headers }) => Object.keys(headers)),
    ).toEqual(row.responseHeaders ?? []);
    for (const response of responses) {
      // The Swagger catalog declares the same `produces` list for every response.
      expect(response.media.map(({ contentType }) => contentType)).toEqual(
        row.responseMedia,
      );
      wireRoots.push(...response.media.map(({ schema }) => schema));
      wireRoots.push(...Object.values(response.headers));
    }
    expect(
      endpoint.errors.flatMap(({ headers }) => Object.keys(headers)),
    ).toEqual([]);
    expect(endpoint.request).toEqual(operation.request);
    if (row.requestMedia === undefined) {
      expect(endpoint.request).toBeUndefined();
    } else {
      expect(
        endpoint.request?.media.map(({ contentType }) => contentType),
      ).toEqual(row.requestMedia);
      expect(endpoint.request?.required).toBe(row.requestRequired);
      wireRoots.push(
        ...(endpoint.request?.media ?? []).map(({ schema }) => schema),
      );
    }
    wireRoots.push(...endpoint.parameters.map(({ schema }) => schema));
  }

  function schema(id: unknown, context: string) {
    if (typeof id !== "string" || !Object.hasOwn(ir.schemas, id)) {
      throw new Error(`Expected a retained schema ID at ${context}`);
    }
    const node = ir.schemas[id];
    expect(node.id).toBe(id);
    return node;
  }

  const reachable = new Map<string, SchemaNode>();
  while (wireRoots.length > 0) {
    const node = schema(wireRoots.pop(), "selected wire roots or schema edges");
    if (reachable.has(node.id)) continue;
    reachable.set(node.id, node);
    wireRoots.push(...schemaEdges(node));
  }
  expect(Object.keys(ir.schemas).sort()).toEqual([...reachable.keys()].sort());

  const models = new Map<string, SchemaNode>();
  for (const node of reachable.values()) {
    const match = /^\/definitions\/([^/]+)$/.exec(node.origin.pointer);
    if (!match) continue;
    expect(node.origin).toMatchObject(sourceOrigin);
    expect(models.has(match[1])).toBe(false);
    models.set(match[1], node);
  }
  expect([...models.keys()].sort()).toEqual(
    [...golden.retainedNamedSchemas].sort(),
  );
  for (const name of golden.omittedNamedSchemas) {
    expect(models.has(name)).toBe(false);
  }

  // A reference site may be a separate inline node. Follow IDs, not object links.
  function follow(id: unknown, context: string) {
    const seen = new Set<string>();
    let node = schema(id, context);
    while (node.ref !== undefined) {
      expect(seen.has(node.id), context).toBe(false);
      seen.add(node.id);
      node = schema(node.ref, context);
    }
    return node;
  }

  for (const [model, ...path] of golden.referencePaths) {
    const target = path.pop()!;
    const context = [model, ...path, target].join(" → ");
    let node = follow(models.get(model)?.id, context);
    let pointer = `/definitions/${escapePointer(model)}`;
    for (const step of path) {
      pointer +=
        step === "items" ? "/items" : `/properties/${escapePointer(step)}`;
      node = follow(
        step === "items" ? node.items : node.properties?.[step],
        context,
      );
    }
    expect(node.id, context).toBe(models.get(target)?.id);
    expect(input.refs, context).toContainEqual({
      fromDocumentId: documentId,
      fromPointer: `${pointer}/$ref`,
      toDocumentId: documentId,
      toPointer: `/definitions/${escapePointer(target)}`,
    });
  }
}
