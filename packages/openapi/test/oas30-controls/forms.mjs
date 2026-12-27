const ok = { description: "ok" };
const responses = { 200: ok };
const media = (value) => ({ content: { "application/json": value } });
const response = (value) => ({ responses: { 200: { ...ok, ...value } } });
const callback = (item) => ({ "{$request.body#/url}": item });
const parameter = { name: "q", in: "query", schema: { type: "string" } };
const local = { $ref: "#/components/schemas/Missing" };
const data = { $ref: "other.json", description: "data" };

function document(operation, components = {}, path = {}) {
  return {
    openapi: "3.0.4",
    info: { title: "Controls", version: "1" },
    paths: { "/selected": { ...path, post: { responses, ...operation } } },
    components,
  };
}

// Reachability is fixture topology, not an invocation of operation selection.
const uses = {
  schemas: (ref) => response(media({ schema: ref })),
  responses: (ref) => ({ responses: { 200: ref } }),
  parameters: (ref) => ({ parameters: [ref] }),
  examples: (ref) => response(media({ examples: { sample: ref } })),
  requestBodies: (ref) => ({ requestBody: ref }),
  headers: (ref) => response({ headers: { result: ref } }),
  securitySchemes: (_, name) => ({ security: [{ [name]: [] }] }),
  links: (ref) => response({ links: { next: ref } }),
  callbacks: (ref) => ({ callbacks: { notify: ref } }),
};

function component(kind, name, value, selected) {
  const ref = { $ref: `#/components/${kind}/${encodeURIComponent(name)}` };
  const operation = selected ? uses[kind](ref, name) : {};
  return document(operation, { [kind]: { [name]: value } });
}

const positions = {
  "path parameter": (r) => document({}, {}, { parameters: [r] }),
  "operation parameter": (r) => document({ parameters: [r] }),
  "parameter schema": (r) =>
    document({ parameters: [{ ...parameter, schema: r }] }),
  "parameter example": (r) =>
    document({ parameters: [{ ...parameter, examples: { sample: r } }] }),
  "request body": (r) => document({ requestBody: r }),
  "request schema": (r) => document({ requestBody: media({ schema: r }) }),
  "encoding header": (r) =>
    document({
      requestBody: media({ encoding: { part: { headers: { result: r } } } }),
    }),
  "default response": (r) => document({ responses: { default: r } }),
  "response header": (r) => document(uses.headers(r)),
  "response link": (r) => document(uses.links(r)),
  "response example": (r) => document(uses.examples(r)),
  "operation callback": (r) => document(uses.callbacks(r)),
  "nested callback": (r) =>
    document(uses.callbacks(callback({ patch: uses.responses(r) }))),
  "unused callback path parameter": (r) =>
    component("callbacks", "A", callback({ parameters: [r] }), false),
  "unused header content": (r) =>
    component("headers", "A", media({ schema: r }), false),
  "unused parameter content": (r) =>
    component(
      "parameters",
      "A",
      { name: "q", in: "query", ...media({ schema: r }) },
      false,
    ),
  "unused response header example": (r) =>
    component(
      "responses",
      "A",
      { ...ok, headers: { h: { schema: {}, examples: { e: r } } } },
      false,
    ),
  "unused body example": (r) =>
    component("requestBodies", "A", media({ examples: { sample: r } }), false),
  "schema property named $ref": (r) =>
    component("schemas", "A", { properties: { $ref: r } }, false),
  "nested schema": (r) =>
    document(
      uses.schemas({
        items: { properties: { p: { additionalProperties: r } } },
      }),
    ),
  "schema not": (r) => component("schemas", "A", { not: r }, false),
};

export function* formCases() {
  for (const kind of Object.keys(uses)) {
    for (const selected of [true, false]) {
      const label = `${selected ? "selected" : "unused"} ${kind}`;
      const make = (name, value) => component(kind, name, value, selected);
      const valid = "aZ0._-";
      const ref = { $ref: `#/components/${kind}/Missing` };
      yield [label, make(valid, ref), true];
      for (const name of ["", "bad:name", "two words", "é", "end\n", "$ref"]) {
        yield [`${label} name ${JSON.stringify(name)}`, make(name, ref), false];
      }
      for (const key of ["description", "x-note"]) {
        yield [
          `${label} sibling ${key}`,
          make(valid, { ...ref, [key]: "x" }),
          false,
        ];
      }
    }
  }
  for (const keyword of ["oneOf", "anyOf", "allOf"]) {
    const wrap = (r) =>
      component("schemas", "A", { [keyword]: [{}, r] }, false);
    yield* referenceCases(keyword, wrap);
  }
  for (const [label, wrap] of Object.entries(positions)) {
    yield* referenceCases(label, wrap);
  }
  for (const method of [
    "get",
    "put",
    "post",
    "delete",
    "options",
    "head",
    "patch",
    "trace",
  ]) {
    yield* referenceCases(`${method} response`, (r) => ({
      ...document({}),
      paths: { "/selected": { [method]: uses.responses(r) } },
    }));
  }
  const pathItem = ($ref) => ({ $ref, summary: "alias", "x-data": data });
  for (const [label, wrap] of [
    ["path", (item) => document({}, {}, item)],
    ["callback path", (item) => document(uses.callbacks(callback(item)))],
  ]) {
    yield [`${label} siblings`, wrap(pathItem("#/paths/~1other")), true];
    yield* referenceCases(`${label} sibling parameter`, (r) =>
      wrap({ ...pathItem("#/paths/~1other"), parameters: [r] }),
    );
    for (const value of [null, "other.yaml#/p", "#anchor", "#/bad~2"]) {
      yield [`${label} ${value}`, wrap(pathItem(value)), false];
    }
  }
  for (const value of [
    "#/a~0b~1c",
    "#/a%20b",
    "#/a%257E2",
    "#/paths/~1selected",
  ]) {
    yield [`local ${value}`, document(uses.schemas({ $ref: value })), true];
  }
  for (const value of [
    "",
    "#anchor",
    "#/a~",
    "#/a%7E2",
    "#/%GG",
    "#/%FF",
    "#/a#b",
    "//host.invalid/x",
    "file:///x",
    "https://example.invalid/x",
  ]) {
    yield [
      `forbidden ${value}`,
      document(uses.schemas({ $ref: value })),
      false,
    ];
  }
  yield [
    "opaque values and map keys",
    {
      ...document(
        {
          parameters: [{ ...parameter, example: data }],
          requestBody: media({ example: data }),
          ...response({
            ...media({ examples: { $ref: { value: data } } }),
            headers: { $ref: { schema: {}, example: data } },
            links: {
              $ref: {
                operationId: "next",
                parameters: { x: data },
                requestBody: data,
              },
            },
          }),
        },
        {
          examples: { A: { value: data } },
          schemas: {
            A: {
              example: data,
              default: data,
              enum: [data],
              properties: { $ref: {} },
              "x-data": data,
            },
          },
        },
      ),
      "x-payload": {
        paths: { "/ignored": data },
        components: { schemas: { "bad:name": data } },
      },
    },
    true,
  ];
}

function* referenceCases(label, wrap) {
  yield [label, wrap(local), true];
  yield [`${label} sibling`, wrap({ ...local, "x-note": true }), false];
  yield [`${label} external`, wrap({ $ref: "other.json" }), false];
  yield [`${label} non-string`, wrap({ $ref: 1 }), false];
}
