import process from "node:process";
import { beforeAll, describe, expect, test } from "vitest";
import { configured } from "../../../../scripts/oas30-fixture.mjs";
import { provision, verify } from "../../../../scripts/oas30-replay-codec.mjs";
import { canonicalJson } from "../../src/plan/canonical.ts";
import {
  byteDigest,
  snapshotUtf8,
  utf8Bytes,
} from "../../src/sync/snapshot-bytes.mjs";
import { document, endpoints, side } from "./s807-fixture.mjs";

const role = "baseline";
const refusal = /^Invalid private replay\.$/u;
const digest = (value) => byteDigest(utf8Bytes(canonicalJson(value)));
const schema = (name) =>
  JSON.stringify(["inventory", "root", "/components/schemas/" + name]);
const unused = schema("Unused");
const negative = schema("Unused/not");
const marker = "synthetic-private-marker";
function capture(doc) {
  return configured(
    JSON.stringify(doc),
    "json",
    endpoints,
    (request) => provision(role, request),
    undefined,
    "inventory",
  );
}
function extended() {
  const doc = document("base");
  doc.components.schemas.Unused = {
    type: "string",
    not: { type: "string", pattern: "^x" },
    description: marker,
    title: marker,
    example: marker,
  };
  doc.components.schemas.Alias = { $ref: "#/components/schemas/Unused" };
  doc.paths["/unused"] = {
    delete: { responses: { 204: { description: marker } } },
  };
  doc.paths["/alias"] = { $ref: "#/paths/~1unused" };
  return doc;
}
let base, extra;
describe.runIf(process.platform === "darwin")("private replay invalid", () => {
  beforeAll(async () => {
    base = await side(role, "base");
    extra = await capture(extended());
  }, 15000);

  // Re-seal only adversarial inputs. No success assertion trusts these pins.
  function rebind({ ...pins }) {
    delete pins.bindingDigest;
    return { ...pins, bindingDigest: digest(pins) };
  }
  function rejectBytes(bytes, pins = base.pins) {
    const changed = rebind({ ...pins, snapshotDigest: byteDigest(bytes) });
    expect(() => verify(role, bytes, changed)).toThrow(refusal);
  }
  function semanticDigest(snapshot) {
    const graph = globalThis.structuredClone(snapshot);
    for (const field of [
      "rawDigest",
      "generatedRoot",
      "intents",
      "endpoints",
      "selectedOperations",
    ])
      delete graph[field];
    delete graph.source.documentDigest;
    return digest(graph);
  }
  function forge(change) {
    const snapshot = JSON.parse(snapshotUtf8(extra.bytes));
    change(snapshot);
    const sourceDigest = semanticDigest(snapshot);
    rejectBytes(utf8Bytes(canonicalJson(snapshot) + "\n"), {
      ...extra.pins,
      sourceDigest,
    });
  }

  test("retains unused negative edges and operation-keyed blockers across path aliases", () => {
    const { snapshot, selectedIR, artifacts } = verify(
      role,
      extra.bytes,
      extra.pins,
    );
    expect(semanticDigest(snapshot)).toBe(extra.pins.sourceDigest);
    expect(snapshot.notEdges).toEqual([{ from: unused, to: negative }]);
    expect(snapshot.schemas[negative].constraints.pattern).toBe("^x");
    expect(snapshot.schemas[unused].unsupported).toContain(
      "/components/schemas/Unused/not",
    );
    const blocked = ["/alias", "/unused"].map((path) =>
      JSON.stringify(["inventory", "DELETE", path]),
    );
    expect(snapshot.blockedOperations).toEqual(blocked);
    expect(
      [...new Set(snapshot.operationFindings.map((f) => f.operationId))].sort(),
    ).toEqual(blocked);
    expect(snapshot.findings).toHaveLength(
      snapshot.operationFindings.length + 1,
    );
    expect(snapshotUtf8(extra.bytes)).not.toContain(marker);
    expect(snapshotUtf8(extra.bytes)).not.toContain('"message":');
    expect(extra.pins.sourceDigest).not.toBe(base.pins.sourceDigest);
    expect(extra.pins.endpointPins).toEqual(base.pins.endpointPins);
    expect(Object.hasOwn(selectedIR.schemas, unused)).toBe(false);
    expect(artifacts).toEqual(verify(role, base.bytes, base.pins).artifacts);
  });

  test("refuses original declarations even when unused or removed by projection", async () => {
    for (const mutate of [
      (d) => (d.servers = []),
      (d) => (d.security = []),
      (d) => (d.components.securitySchemes = {}),
      (d) => (d.paths["/unused"].delete.security = []),
      (d) =>
        (d.components.links = {
          Next: {
            operationId: "next",
            server: { url: "https://example.invalid" },
          },
        }),
      (d) =>
        (d.components.callbacks = {
          Event: {
            "{$request.body#/url}": {
              post: { security: [], responses: { 204: { description: "OK" } } },
            },
          },
        }),
      (d) => (d.components.schemas.Item.properties.id.description = marker),
      (d) => (d.components.schemas.Unused.enum = ["https://example.invalid"]),
      (d) => (d.components.schemas.Unused.enum = ["/Users/synthetic/private"]),
      (d) => (d.components.schemas.Unused.enum = ["Bearer " + marker]),
      (d) =>
        (d.components.schemas.Unused.enum = [String.raw`\\host\share\fixture`]),
      (d) => (d.components.schemas.Item.not = { type: "string" }),
    ]) {
      const doc = extended();
      mutate(doc);
      await expect(capture(doc), String(mutate)).rejects.toThrow(refusal);
    }
  }, 20000);

  test.each([
    "/Volumes/synthetic/private.pem",
    "/etc/synthetic/token",
    "/opt/local/private",
    "/paths/not-a-pointer-here",
  ])(
    "refuses absolute host literal %s even in unused schemas",
    async (literal) => {
      const doc = extended();
      doc.components.schemas.Unused = { type: "string", enum: [literal] };
      await expect(capture(doc)).rejects.toThrow(refusal);
    },
  );

  test("rejects malformed and noncanonical bytes even with a matching byte pin", () => {
    const text = snapshotUtf8(base.bytes);
    const body = text.slice(0, -1);
    for (const invalid of [
      "",
      body,
      text + "\n",
      body + "\r\n",
      "\uFEFF" + text,
      " " + text,
      text.slice(1),
      text.replace('"inventory"', '"\\u0069nventory"'),
      text.replace('"irVersion":1', '"irVersion":1.0'),
      text.replace('"irVersion":1', '"irVersion":1,"irVersi\\u006fn":1'),
      ...["__proto__", "prototype", "constructor"].map(
        (key) => '{"' + key + '":{},' + text.slice(1),
      ),
    ]) {
      expect(invalid).not.toBe(text);
      rejectBytes(utf8Bytes(invalid));
    }
    rejectBytes(Uint8Array.of(0xc0, 0xaf));
    rejectBytes(new Uint8Array(256 * 1024 + 1));
    const shared = new Uint8Array(new SharedArrayBuffer(base.bytes.length));
    shared.set(base.bytes);
    const detached = base.bytes.slice();
    globalThis.structuredClone(detached, { transfer: [detached.buffer] });
    for (const bytes of [
      shared,
      detached,
      base.bytes.buffer,
      Array.from(base.bytes),
      new Proxy(base.bytes, {}),
    ])
      expect(() => verify(role, bytes, base.pins)).toThrow(refusal);
  });

  test("requires the complete role-bound evidence and recomputes derived pins", () => {
    const { bytes, pins } = base;
    expect(() => verify("candidate", bytes, pins)).toThrow(refusal);
    expect(() => verify(role, bytes, extra.pins)).toThrow(refusal);
    expect(() => verify(role, extra.bytes, pins)).toThrow(refusal);
    expect(() =>
      verify(role, bytes, { ...pins, bindingDigest: pins.rawDigest }),
    ).toThrow(refusal);
    for (const key of Object.keys(pins)) {
      if (key === "bindingDigest") continue;
      const changed = globalThis.structuredClone(pins);
      delete changed[key];
      expect(() => verify(role, bytes, rebind(changed)), key).toThrow(refusal);
    }
    for (const mutate of [
      (p) => (p.role = "candidate"),
      (p) => (p.profile.mode = "runtime"),
      (p) => (p.toolchain.node = "0.0.0"),
      (p) => (p.generatedRoot = "elsewhere/"),
      (p) => (p.extra = true),
      (p) => delete p.endpointPins["orders.detail"],
      (p) =>
        (p.endpointPins["catalog.detail"] = p.endpointPins["orders.detail"]),
      (p) => (p.manifest[0].owners = []),
      (p) => p.manifest.pop(),
      (p) => p.signatures.pop(),
      ...Object.keys(pins)
        .filter((key) => key.endsWith("Digest") && key !== "bindingDigest")
        .map((key) => (p) => (p[key] = digest("stale"))),
    ]) {
      const changed = globalThis.structuredClone(pins);
      mutate(changed);
      expect(
        () => verify(role, bytes, rebind(changed)),
        String(mutate),
      ).toThrow(refusal);
    }
  });

  test("never invokes pin accessors or proxy traps", () => {
    let calls = 0;
    const trap = () => {
      calls++;
      throw new Error(marker);
    };
    const hidden = Object.defineProperty({ ...base.pins }, "hidden", {
      value: marker,
    });
    const getter = Object.defineProperty({ ...base.pins }, "role", {
      get: trap,
    });
    const proxy = new Proxy(base.pins, { ownKeys: trap, get: trap });
    const sparse = globalThis.structuredClone(base.pins);
    delete sparse.manifest[0];
    for (const pins of [
      hidden,
      getter,
      proxy,
      sparse,
      { ...base.pins, [Symbol()]: true },
    ])
      expect(() => verify(role, base.bytes, pins)).toThrow(refusal);
    expect(calls).toBe(0);
  });

  const unusedOp = (s) => s.source.operations[s.blockedOperations[0]];
  const warning = (s) => s.findings.find((f) => f.schemaId === unused);
  const alias = (s) => s.refs.find((edge) => edge.kind === "PathItem");
  const forgeries = {
    "wrong format": (s) => (s.format = "swagger"),
    "wrong IR version": (s) => (s.irVersion = 2),
    "mixed source version": (s) => (s.source.version = "3.0.4"),
    "missing findings": (s) => delete s.operationFindings,
    "omitted operation finding": (s) => s.operationFindings.pop(),
    "lost alias blocker": (s) => s.blockedOperations.pop(),
    "lost schema warning": (s) =>
      s.findings.splice(s.findings.indexOf(warning(s)), 1),
    "duplicate schema warning": (s) => s.findings.push(warning(s)),
    "downgraded warning": (s) => (warning(s).severity = "info"),
    "duplicate exclusion": (s) =>
      s.schemas[unused].unsupported.push(warning(s).origin.pointer),
    "omitted negation": (s) => (s.notEdges = []),
    "dangling negation": (s) => delete s.schemas[negative],
    "positive substitute": (s) => (s.notEdges[0].to = schema("Item")),
    "orphan negation": (s) => {
      s.notEdges = [];
      s.findings = s.findings.filter((f) => !f.schemaId);
      delete s.schemas[unused].unsupported;
    },
    "forged schema origin": (s) =>
      (s.schemas[negative].origin.documentId = "other"),
    "redirected property": (s) =>
      (s.schemas[schema("Item")].properties.id = unused),
    "lost reference": (s) =>
      (s.refs = s.refs.filter((edge) => edge.kind !== "Schema")),
    "wrong kind": (s) => (alias(s).kind = "Schema"),
    "transport cycle": (s) => (alias(s).toPointer = "/paths/~1alias"),
    "foreign reference": (s) => (alias(s).fromDocumentId = "foreign"),
    "invented path alias": (s) =>
      s.refs.push({ ...alias(s), fromPointer: "/paths/~1ghost/$ref" }),
    "lost declaration": (s) =>
      (unusedOp(s).origin.pointer = "/paths/~1alias/delete"),
    "missing operation": (s) =>
      delete s.source.operations[s.blockedOperations[0]],
    "hidden raw data": (s) => (s.schemas[unused].description = marker),
    "oversized pattern": (s) =>
      (s.schemas[negative].constraints.pattern = "x".repeat(4097)),
    "negative length": (s) => (s.schemas[negative].constraints.minLength = -1),
    "reference sibling": (s) => (s.schemas[schema("Alias")].types = ["string"]),
    "object constraint": (s) =>
      (s.schemas[negative].constraints.pattern = { example: marker }),
    "object status": (s) =>
      (unusedOp(s).responses[0].status = { example: marker }),
    "object format": (s) => (s.schemas[unused].format = { example: marker }),
    "missing endpoint": (s) => delete s.endpoints["orders.detail"],
    "false selection": (s) => s.selectedOperations.push(s.blockedOperations[0]),
  };
  test.each(Object.entries(forgeries))(
    "rejects forged graph: %s",
    (_name, change) => forge(change),
  );

  test("accepts exactly 256 KiB of canonical evidence but not one byte more", async () => {
    const doc = extended();
    const node = doc.components.schemas.Unused.not;
    node.enum = Array.from({ length: 128 }, (_, i) => String(i));
    const initial = await capture(doc);
    const padding = 256 * 1024 - initial.bytes.length;
    node.enum = node.enum.map(
      (value, i) =>
        value +
        "x".repeat(Math.floor(padding / 128) + (i < padding % 128 ? 1 : 0)),
    );
    const { bytes, pins } = await capture(doc);
    expect(bytes.length).toBe(256 * 1024);
    expect(verify(role, bytes, pins).resourcePin.snapshotDigest).toBe(
      byteDigest(bytes),
    );
    node.enum[0] += "x";
    await expect(capture(doc)).rejects.toThrow(refusal);
  });

  test("binds recursive errors and response headers to the owning endpoint only", async () => {
    const doc = document("base");
    const problem = { $ref: "#/components/schemas/Problem" };
    doc.components.schemas.Problem = {
      type: "object",
      properties: { cause: problem },
    };
    doc.paths[endpoints[0].source.path].get.responses[404] = {
      description: "Not found",
      content: { "application/json": { schema: problem } },
      headers: { "X-Trace": { schema: { type: "string" } } },
    };
    const { bytes, pins } = await capture(doc);
    const { selectedIR } = verify(role, bytes, pins);
    const error = selectedIR.endpoints["catalog.detail"].errors[0];
    expect(error.status).toBe("404");
    expect(selectedIR.schemas[error.media[0].schema].ref).toBe(
      schema("Problem"),
    );
    expect(selectedIR.schemas[schema("Problem/properties/cause")].ref).toBe(
      schema("Problem"),
    );
    expect(Object.values(error.headers)).toHaveLength(1);
    const [header] = Object.values(error.headers);
    expect(selectedIR.schemas[header].origin.pointer).toBe(
      "/paths/~1catalog~1items~1{itemId}/get/responses/404/headers/X-Trace/schema",
    );
    expect(pins.endpointPins["orders.detail"]).toEqual(
      base.pins.endpointPins["orders.detail"],
    );
    expect(pins.endpointPins["catalog.detail"]).not.toEqual(
      base.pins.endpointPins["catalog.detail"],
    );
    const stale = globalThis.structuredClone(pins);
    stale.endpointPins["catalog.detail"] =
      base.pins.endpointPins["catalog.detail"];
    expect(() => verify(role, bytes, rebind(stale))).toThrow(refusal);
  });
});
