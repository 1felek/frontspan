import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ceilings, resolveOffline } from "../../src/resolve/index.js";

const accessed = vi.hoisted(() => []);
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal();
  return {
    ...fs,
    lstatSync(path, ...args) {
      accessed.push(["stat", path]);
      return fs.lstatSync(path, ...args);
    },
    openSync(path, ...args) {
      accessed.push(["open", path]);
      return fs.openSync(path, ...args);
    },
    readSync(...args) {
      accessed.push(["read"]);
      return fs.readSync(...args);
    },
  };
});

let project;
let contracts;
let root;
const source = (paths = {}) => ({
  openapi: "3.1.2",
  info: { title: "Synthetic", version: "1" },
  paths,
});
const operation = (ref, operationId) => ({
  ...(operationId ? { operationId } : {}),
  responses: {
    200: {
      description: "Synthetic",
      content: { "application/json": { schema: { $ref: ref } } },
    },
  },
});
const withRef = (ref) => source({ "/item": { get: operation(ref) } });
const write = (path, value) => writeFileSync(path, JSON.stringify(value));
const digest = (text) =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`;
const gate = () => vi.fn(() => true); // An orchestration spy, not a structural validator.
const input = (options = {}) => ({
  resourceId: "catalog",
  rootFile: root,
  allowedRoots: [{ id: "fixtures", directory: contracts }],
  ...options,
});
const issue = (code, phase) => ({
  ok: false,
  diagnostics: [expect.objectContaining({ code, phase, severity: "error" })],
});

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "frontspan-local-oas-"));
  contracts = join(project, "contracts");
  mkdirSync(contracts);
  root = join(contracts, "catalog.json");
  accessed.length = 0;
});

afterEach(() => {
  rmSync(project, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

describe("bounded offline resolver", () => {
  test("does not touch the filesystem without an original-version structural validator", () => {
    expect(resolveOffline(input(), undefined)).toEqual(
      issue("OAS_ORIGINAL_VALIDATION_REQUIRED", "parse"),
    );
    expect(accessed).toEqual([]);
  });

  test("rejects unsupported dialects and does not run validation or resolution", () => {
    write(root, { ...withRef("./unread.yaml"), openapi: "3.2.0" });
    const validate = gate();
    expect(resolveOffline(input(), validate)).toEqual(
      issue("OAS_UNSUPPORTED_VERSION", "parse"),
    );
    expect(validate).not.toHaveBeenCalled();
    expect(accessed.some(([, path]) => path?.includes("unread.yaml"))).toBe(
      false,
    );
  });

  test("requires original validation before following references and redacts failures", () => {
    write(root, withRef("./unread.yaml"));
    const validate = vi.fn(() => false);
    expect(resolveOffline(input(), validate)).toEqual(
      issue("OAS_ORIGINAL_INVALID", "parse"),
    );
    expect(validate).toHaveBeenCalledOnce();
    expect(validate.mock.calls[0][0].dialect).toBe("3.1.2");
    expect(Object.isFrozen(validate.mock.calls[0][0].document.paths)).toBe(
      true,
    );
    expect(accessed.some(([, path]) => path?.includes("unread.yaml"))).toBe(
      false,
    );
    const exception = resolveOffline(input(), () => {
      throw new Error(project);
    });
    expect(JSON.stringify(exception)).not.toContain(project);
    expect(exception.ok).toBe(false);
  });

  test("loads transitive granted documents once, with raw digests and symbolic escaped pointers", () => {
    const ordered = withRef("./models/outer.json#/$defs/Shape~1~0");
    ordered.paths["/other"] = {
      get: operation("models/outer.json#/$defs/Shape~1~0"),
    };
    write(root, ordered);
    mkdirSync(join(contracts, "models"));
    write(join(contracts, "models", "outer.json"), {
      $defs: {
        "Shape/~": {
          type: "object",
          properties: { item: { $ref: "../leaf.yaml" } },
        },
      },
    });
    writeFileSync(join(contracts, "leaf.yaml"), "type: string\n");
    const validate = gate();
    const result = resolveOffline(input(), validate);
    expect(result.ok).toBe(true);
    expect(result.value.dialect).toBe("3.1.2");
    expect(result.value.rootDocumentId).toBe("root");
    expect(result.value.documents.root.rawDigest).toBe(
      digest(JSON.stringify(ordered)),
    );
    const outer = '["local","fixtures","models/outer.json"]';
    const leaf = '["local","fixtures","leaf.yaml"]';
    expect(result.value.documents[leaf].rawDigest).toBe(
      digest("type: string\n"),
    );
    expect(
      result.value.documents.root.json.paths["/item"].get.responses["200"]
        .content["application/json"].schema.$ref,
    ).toContain("Shape~1~0");
    expect(result.value.refs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fromDocumentId: "root",
          toDocumentId: outer,
          toPointer: "/$defs/Shape~1~0",
        }),
        {
          fromDocumentId: outer,
          fromPointer: "/$defs/Shape~1~0/properties/item/$ref",
          toDocumentId: leaf,
          toPointer: "",
        },
      ]),
    );
    expect(result.value.refs).toHaveLength(3);
    expect(validate).toHaveBeenCalledOnce();
    expect(
      accessed.filter(
        ([op, path]) => op === "open" && basename(path) === "outer.json",
      ),
    ).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(project);
    expect(resolveOffline(input(), gate())).toEqual(result);
  });

  test.each([
    "https://example.invalid/private.json",
    "../outside.json",
    "/private/secret.json",
    "./private.yaml?token=synthetic",
  ])("denies disallowed paths before candidate reads: %s", (ref) => {
    write(root, withRef(ref));
    write(join(project, "outside.json"), { type: "string" });
    const fetch = vi.fn(() => {
      throw new Error("unexpected fetch");
    });
    vi.stubGlobal("fetch", fetch);
    expect(resolveOffline(input(), gate())).toEqual(
      issue("REF_FORBIDDEN", "resolve"),
    );
    expect(
      accessed
        .filter(([op]) => op === "open")
        .map(([, path]) => basename(path)),
    ).toEqual(["catalog.json"]);
    expect(accessed.some(([, path]) => path?.endsWith("outside.json"))).toBe(
      false,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  test("rejects duplicate operationId annotations on effective Path Item aliases", () => {
    write(root, {
      ...source({
        "/preview": { $ref: "#/components/pathItems/Shared" },
        "/published": { $ref: "#/components/pathItems/Shared" },
      }),
      components: {
        pathItems: {
          Shared: {
            get: {
              operationId: "same",
              responses: { 204: { description: "Synthetic" } },
            },
          },
        },
      },
    });
    expect(resolveOffline(input(), gate())).toEqual(
      issue("OAS_DUPLICATE_OPERATION_ID", "resolve"),
    );
  });

  test("local external paths are denied by default", () => {
    write(root, withRef("./leaf.json"));
    write(join(contracts, "leaf.json"), { type: "string" });
    expect(resolveOffline(input({ allowedRoots: [] }), gate())).toEqual(
      issue("REF_FORBIDDEN", "resolve"),
    );
    expect(accessed.some(([, path]) => path?.endsWith("leaf.json"))).toBe(
      false,
    );
  });

  test.each(["leaf", "directory"])(
    "rejects %s symlinks before reading targets",
    (kind) => {
      mkdirSync(join(project, "outside"));
      write(join(project, "outside", "hidden.json"), { type: "string" });
      if (kind === "leaf") {
        symlinkSync(
          join(project, "outside", "hidden.json"),
          join(contracts, "alias.json"),
        );
        write(root, withRef("alias.json"));
      } else {
        symlinkSync(join(project, "outside"), join(contracts, "alias"));
        write(root, withRef("alias/hidden.json"));
      }
      expect(resolveOffline(input(), gate())).toEqual(
        issue("REF_FORBIDDEN", "resolve"),
      );
      expect(accessed.some(([, path]) => path?.endsWith("hidden.json"))).toBe(
        false,
      );
      expect(
        accessed
          .filter(([op]) => op === "open")
          .map(([, path]) => basename(path)),
      ).toEqual(["catalog.json"]);
    },
  );

  test("does not normalize dot segments across symlinks in caller grants", () => {
    write(root, source());
    mkdirSync(join(project, "outside"));
    symlinkSync(join(project, "outside"), join(contracts, "alias"));
    const aliasedRoot = `${contracts}/alias/../catalog.json`;
    expect(resolveOffline(input({ rootFile: aliasedRoot }), gate())).toEqual(
      issue("REF_FORBIDDEN", "load"),
    );
    expect(
      resolveOffline(
        input({
          allowedRoots: [
            { id: "fixtures", directory: `${contracts}/alias/..` },
          ],
        }),
        gate(),
      ),
    ).toEqual(issue("REF_FORBIDDEN", "load"));
    expect(accessed.some(([op]) => op === "open")).toBe(false);
  });

  test("alternate case cannot assign a second document identity on case-insensitive hosts", () => {
    write(
      root,
      source({
        "/a": { get: operation("./leaf.json") },
        "/b": { get: operation("./LEAF.json") },
      }),
    );
    write(join(contracts, "leaf.json"), { type: "string" });
    const result = resolveOffline(input({ limits: { documents: 2 } }), gate());
    if (!existsSync(join(contracts, "LEAF.json"))) {
      expect(result).toEqual(issue("REF_UNRESOLVED", "resolve"));
      return;
    }
    expect(result.ok).toBe(true);
    expect(Object.keys(result.value.documents)).toEqual([
      '["local","fixtures","leaf.json"]',
      "root",
    ]);
    expect(new Set(result.value.refs.map((ref) => ref.toDocumentId)).size).toBe(
      1,
    );
    expect(accessed.filter(([op]) => op === "open")).toHaveLength(2);
  });

  test("referenced full documents require validation under the original matching version", () => {
    const path = join(contracts, "external.json");
    write(root, withRef("external.json#/components/schemas/Leaf"));
    const external = {
      ...source(),
      components: { schemas: { Leaf: { type: "string" } } },
    };
    write(path, external);
    const validate = vi
      .fn()
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    expect(resolveOffline(input(), validate)).toEqual(
      issue("REF_DOCUMENT_VALIDATION", "resolve"),
    );
    expect(validate).toHaveBeenCalledTimes(2);
    write(path, { ...external, openapi: "3.1.0" });
    expect(resolveOffline(input(), gate())).toEqual(
      issue("REF_DOCUMENT_VALIDATION", "resolve"),
    );
    write(path, external);
    expect(resolveOffline(input(), gate()).ok).toBe(true);
  });

  test("reports missing documents and pointers without authored paths or URI fragments", () => {
    write(root, withRef("./not-present.json#/synthetic-private"));
    const missing = resolveOffline(input(), gate());
    expect(missing).toEqual(issue("REF_UNRESOLVED", "resolve"));
    expect(JSON.stringify(missing)).not.toContain("synthetic-private");
    write(join(contracts, "not-present.json"), { type: "string" });
    expect(resolveOffline(input(), gate())).toEqual(missing);
  });

  test("enforces lower caller budgets and never increases a hard ceiling", () => {
    const rootText = JSON.stringify(withRef("leaf.json"));
    const leafText = JSON.stringify({ type: "string" });
    writeFileSync(root, rootText);
    writeFileSync(join(contracts, "leaf.json"), leafText);
    expect(resolveOffline(input({ limits: { documents: 1 } }), gate())).toEqual(
      issue("REF_LIMIT", "resolve"),
    );
    expect(
      accessed.some(
        ([op, path]) => op === "open" && path?.endsWith("leaf.json"),
      ),
    ).toBe(false);
    expect(
      resolveOffline(
        input({ limits: { documentBytes: rootText.length - 1 } }),
        gate(),
      ),
    ).toEqual(issue("REF_LIMIT", "load"));
    expect(
      resolveOffline(
        input({
          limits: { totalBytes: rootText.length + leafText.length - 1 },
        }),
        gate(),
      ),
    ).toEqual(issue("REF_LIMIT", "resolve"));
    expect(
      resolveOffline(
        input({ limits: { totalBytes: rootText.length + leafText.length } }),
        gate(),
      ).ok,
    ).toBe(true);
    expect(
      resolveOffline(input({ limits: { nodes: ceilings.nodes + 1 } }), gate()),
    ).toEqual(issue("OAS_LIMIT_INVALID", "load"));
    expect(resolveOffline(input({ limits: { nodes: 1 } }), gate())).toEqual(
      issue("OAS_NODES", "parse"),
    );
  });
});
