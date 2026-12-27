import {
  maxExpandedNodes,
  maxInlineDepth,
} from "../packages/codegen/src/types/schema.ts";

// Private admission before AST construction (even union deduplication prints
// types). These are work units, not an exact heap or final file-size bound.
export function checkRenderWork(ir, plan) {
  const names = new Map();
  let work = 8 * 1024 * 1024;
  let literals = 1024 * 1024;
  let nodes = maxExpandedNodes;
  function charge(units) {
    work -= units;
    if (work < 0) throw limit;
  }
  const limit = Symbol();
  function doc(id, copies) {
    const text = ir.schemas[id].description;
    if (text !== undefined) {
      charge(6 * text.length * copies);
      for (const c of text)
        if (c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029")
          charge(144 * copies);
    }
  }
  function visit(id, depth = 1, copies = 1, declaration = false) {
    charge(16 * copies);
    if (!declaration && names.has(id)) {
      charge(names.get(id).length * copies);
      return;
    }
    if (depth > maxInlineDepth || --nodes < 0) throw limit;
    const node = ir.schemas[id];
    const child = (target, n = copies) => visit(target, depth + 1, n);
    if (node.ref !== undefined) return child(node.ref);
    for (const value of node.enum ?? []) {
      // Charge source UTF-16 plus quotes, reserving worst-case escaping
      // separately. Even duplicate literals cost work before deduplication.
      const size = typeof value === "string" ? value.length + 2 : 24;
      literals -= size * copies;
      if (literals < 0) throw limit;
      charge((6 * size + 8) * copies);
    }
    for (const group of [node.allOf, node.oneOf, node.anyOf])
      for (const member of group ?? []) child(member);
    if (node.items !== undefined) child(node.items);
    const indexed = typeof node.additionalProperties === "string";
    const properties = node.properties ?? {};
    let missing = 0;
    for (const key of node.required ?? []) {
      charge((16 + 6 * key.length) * copies);
      if (!Object.hasOwn(properties, key)) missing++;
    }
    // The printer reuses each property type in a typed index union. A
    // required undeclared key also reuses the additional type at both sites.
    if (indexed) child(node.additionalProperties, copies * (1 + 2 * missing));
    for (const key in properties) {
      if (!Object.hasOwn(properties, key)) continue;
      charge((16 + 6 * key.length) * copies);
      doc(properties[key], copies);
      child(properties[key], indexed ? 2 * copies : copies);
    }
  }
  try {
    for (const symbol of plan.symbols) {
      charge(64 + symbol.exportName.length + symbol.path.length);
      if (symbol.role === "model")
        names.set(symbol.owner[1], symbol.exportName);
    }
    for (const id of names.keys()) {
      doc(id, 1);
      visit(id, 1, 1, true);
    }
    for (const endpoint of Object.values(ir.endpoints)) {
      for (const parameter of endpoint.parameters) {
        charge(16 + 6 * parameter.name.length);
        doc(parameter.schema, 1);
        visit(parameter.schema);
      }
      // EndpointTypes uses one schema per request and distinct success schemas.
      for (const bodies of [[endpoint.request], endpoint.success]) {
        const ids = new Set();
        for (const body of bodies)
          for (const media of body?.media ?? [])
            if (media.schema !== undefined) ids.add(media.schema);
        for (const id of ids) visit(id);
      }
    }
    return true;
  } catch (error) {
    if (error !== limit) throw error;
    return false;
  }
}
