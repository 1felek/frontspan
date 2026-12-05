import { Buffer } from "node:buffer";
import { expect, it } from "vitest";
import { verifySnapshot } from "../../src/sync/snapshot.js";
import {
  bytes,
  canonical,
  digest,
  endpoint,
  fixture,
  item,
  op,
  pass,
  resource,
} from "./snapshot-fixture.mjs";

const audit = JSON.stringify([resource, "GET", "/audit"]);
const branch = JSON.stringify([resource, "root", "/definitions/Branch"]);
const spare = JSON.stringify([resource, "root", "/definitions/Spare"]);

function fail(input, code, expected) {
  expect(verifySnapshot(resource, input, expected)).toMatchObject({
    ok: false,
    diagnostics: [{ code }],
  });
}

it("keeps raw, full source, exact snapshot and selected recursive evidence separate", () => {
  const value = fixture();
  const chunk = bytes(value);
  const result = pass(verifySnapshot(resource, chunk));
  const { documentDigest, ...source } = value.source;
  expect(result.resourcePin).toEqual({
    sourceVersion: "2.0",
    rawDigest: documentDigest,
    snapshotDigest: digest(chunk),
    sourceDigest: digest(
      canonical({
        irVersion: 1,
        source,
        basePath: value.basePath,
        schemas: value.schemas,
        blockedOperations: [audit],
      }),
    ),
  });
  const selected = {
    [item]: value.schemas[item],
    [branch]: value.schemas[branch],
  };
  expect(result.selectedIR.schemas).toEqual(selected);
  expect(Object.keys(result.selectedIR.sources[resource].operations)).toEqual([
    op,
  ]);
  expect(result.endpointPins[endpoint]).toEqual({
    sourceOperationId: op,
    exposedDigest: digest(
      canonical({
        irVersion: 1,
        endpoint: value.endpoints[endpoint],
        schemas: selected,
      }),
    ),
  });
  value.source.documentDigest = digest("different raw bytes");
  const rawOnly = pass(verifySnapshot(resource, bytes(value)));
  expect(rawOnly.resourcePin.sourceDigest).toBe(
    result.resourcePin.sourceDigest,
  );
  expect(rawOnly.resourcePin.snapshotDigest).not.toBe(
    result.resourcePin.snapshotDigest,
  );
  expect(rawOnly.endpointPins).toEqual(result.endpointPins);
  value.schemas[spare].types = ["object"];
  const unselected = pass(verifySnapshot(resource, bytes(value)));
  expect(unselected.resourcePin.sourceDigest).not.toBe(
    rawOnly.resourcePin.sourceDigest,
  );
  expect(unselected.endpointPins).toEqual(rawOnly.endpointPins);
});

it("checks whole bytes before trusting any payload, then checks independent source pins", () => {
  const canonicalBytes = bytes(fixture());
  const { resourcePin } = pass(verifySnapshot(resource, canonicalBytes));
  pass(verifySnapshot(resource, canonicalBytes, resourcePin));
  fail(undefined, "SNAPSHOT_MISSING", resourcePin);
  fail(
    Buffer.concat([canonicalBytes, Buffer.from("\n")]),
    "SNAPSHOT_BYTES_MISMATCH",
    resourcePin,
  );
  for (const key of ["sourceDigest", "rawDigest"])
    fail(canonicalBytes, "SNAPSHOT_SOURCE_MISMATCH", {
      ...resourcePin,
      [key]: digest(key),
    });
});

it("rejects damaged text, versions, pollution and diagnostic payload echo", () => {
  const input = bytes(fixture());
  fail(
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), input]),
    "SNAPSHOT_INVALID",
  );
  fail(Buffer.from([0xc0, 0x80]), "SNAPSHOT_INVALID");
  fail(Buffer.alloc(262145), "SNAPSHOT_INVALID");
  const text = input.toString();
  fail(
    Buffer.from(text.replace('"snapshotVersion":1', '"snapshotVersion":2')),
    "SNAPSHOT_VERSION",
  );
  fail(
    Buffer.from(text.replace('"irVersion":1', '"irVersion":1,"irVersion":1')),
    "SNAPSHOT_INVALID",
  );
  fail(
    Buffer.from(text.replace('"irVersion":1', '"__proto__":{},"irVersion":1')),
    "SNAPSHOT_INVALID",
  );
  const value = fixture();
  value.schemas[item].description = "SYNTHETIC_PRIVATE_TEXT";
  const result = verifySnapshot(resource, bytes(value));
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result)).not.toContain("SYNTHETIC_PRIVATE_TEXT");
});

it.each([
  [
    "unselected dangling ref",
    (s) => {
      s.schemas[spare].ref = "missing";
    },
  ],
  [
    "unselected dangling operation header",
    (s) => {
      s.source.operations[audit].responses[0].headers.Link = "missing";
    },
  ],
  [
    "forged schema origin",
    (s) => {
      s.schemas[item].origin.pointer = "/fake";
    },
  ],
  [
    "absolute document identity",
    (s) => {
      s.schemas[item].origin.documentId = "/tmp/private";
    },
  ],
  [
    "forged operation identity",
    (s) => {
      s.source.operations[op].path = "/fake";
    },
  ],
  [
    "operation blocker",
    (s) => {
      s.blockedOperations = [op];
    },
  ],
  [
    "selected unsupported schema",
    (s) => {
      s.schemas[branch].unsupported = ["/unsupported"];
    },
  ],
  [
    "selected projection mismatch",
    (s) => {
      s.endpoints[endpoint].success[0].media[0].schema = branch;
    },
  ],
  [
    "unknown security scheme",
    (s) => {
      s.source.operations[op].security = [{ missing: [] }];
    },
  ],
  [
    "OAuth destinations",
    (s) => {
      s.source.securitySchemes.oauth = {
        kind: "oauth2",
        metadata: {
          flow: "implicit",
          scopes: [],
          authorizationUrl: "https://secret.invalid",
        },
      };
    },
  ],
])("rejects %s independently of the snapshot byte pin", (_name, change) => {
  const value = fixture();
  change(value);
  fail(bytes(value), "SNAPSHOT_INVALID");
});

it("keeps base-path drift and verified graphs immutable", () => {
  const value = fixture();
  const first = pass(verifySnapshot(resource, bytes(value)));
  value.basePath = "/v2";
  const second = pass(verifySnapshot(resource, bytes(value)));
  expect(first.resourcePin.sourceDigest).not.toBe(
    second.resourcePin.sourceDigest,
  );
  expect(first.endpointPins).toEqual(second.endpointPins);
  expect(Object.isFrozen(first.selectedIR.endpoints[endpoint].source)).toBe(
    true,
  );
  expect(Object.isFrozen(first.snapshot.schemas[item].properties)).toBe(true);
});

it("checks media identity and refuses a selected stream without trusting the blocker list", () => {
  const value = fixture();
  const media = (types) => {
    const entries = types.map((contentType) => ({ contentType, schema: item }));
    value.source.operations[op].responses[0].media = entries;
    value.endpoints[endpoint].success[0].media = entries;
  };
  media(["application/json; profile=one", "application/json; profile=two"]);
  pass(verifySnapshot(resource, bytes(value)));
  media([
    "application/json; CHARSET=UTF-8",
    'Application/JSON;charset="utf-8"',
  ]);
  fail(bytes(value), "SNAPSHOT_INVALID");
  media(["application/json; broken"]);
  fail(bytes(value), "SNAPSHOT_INVALID");
  media(["text/event-stream"]);
  fail(bytes(value), "SNAPSHOT_INVALID");
  delete value.endpoints[endpoint];
  pass(verifySnapshot(resource, bytes(value)));
});

it.each([
  { types: [] },
  { types: ["object", "string"] },
  { types: ["string", "null"] },
])("refuses non-normalized Swagger types %j", ({ types }) => {
  const value = fixture();
  value.schemas[item].types = types;
  fail(bytes(value), "SNAPSHOT_INVALID");
});

it.each([
  { location: "query", types: ["null", "string"] },
  { location: "path", types: ["array"] },
])(
  "rejects unsupported parameter wire shapes even when not marked blocked: %j",
  ({ location, types }) => {
    const value = fixture();
    const pointer = "/paths/~1items/get/parameters/0";
    const id = JSON.stringify([resource, "root", pointer]);
    const origin = {
      resourceId: resource,
      documentId: "root",
      pointer,
      sourceVersion: "2.0",
    };
    value.schemas[id] = {
      id,
      origin,
      types,
      ...(location === "path" ? { items: item } : {}),
    };
    const path = location === "path" ? "/items/{key}" : "/items";
    const operationId = JSON.stringify([resource, "GET", path]);
    const parameters = [
      {
        name: "key",
        in: location,
        required: location === "path",
        schema: id,
        style: location === "path" ? "simple" : "form",
        explode: false,
        allowReserved: false,
        origin,
      },
    ];
    const operation = value.source.operations[op];
    delete value.source.operations[op];
    value.source.operations[operationId] = {
      ...operation,
      id: operationId,
      path,
      parameters,
    };
    value.endpoints[endpoint].source.operationId = operationId;
    value.endpoints[endpoint].parameters = parameters;
    fail(bytes(value), "SNAPSHOT_INVALID");
    delete value.endpoints[endpoint];
    pass(verifySnapshot(resource, bytes(value)));
  },
);

it("allows ordinary dot-prefixed base segments, but not traversal", () => {
  const value = fixture();
  value.basePath = "/.well-known";
  pass(verifySnapshot(resource, bytes(value)));
  value.basePath = "/.well-known/../";
  fail(bytes(value), "SNAPSHOT_INVALID");
});
