import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { expect, test } from "vitest";
import { captureOriginal } from "../preflight/oas30/capture.mjs";
import { validForms } from "../preflight/oas30/forms.mjs";

// Exercise the configured path all the way through the real worker. JSON
// flow notation for the nested values also makes their YAML meaning exact.
test.runIf(process.platform === "darwin")(
  "configured root binds the admitted bytes to an independent pin",
  async () => {
    const projectRoot = realpathSync.native(
      mkdtempSync(join(tmpdir(), "original-")),
    );
    const put = (path, doc) =>
      writeFileSync(join(projectRoot, path), JSON.stringify(doc));
    try {
      for (const name of ["frontspan/resources", "frontspan/endpoints/items"])
        mkdirSync(join(projectRoot, name), { recursive: true });
      put("frontspan.config.json", {
        schemaVersion: 1,
        project: { name: "synthetic" },
      });
      put("frontspan/endpoints/items/list.json", {
        schemaVersion: 1,
        id: "items.list",
        domain: "items",
        name: "listItems",
        resourceId: "items",
        source: { method: "GET", path: "/items" },
        execution: { mode: "types-only" },
        query: { kind: "none" },
        response: { kind: "data" },
      });
      for (const format of ["json", "yaml"]) {
        const path = "items." + format;
        const rootFile = join(projectRoot, path);
        put("frontspan/resources/items.json", {
          schemaVersion: 1,
          id: "items",
          kind: "http",
          contract: { kind: "file", path },
        });
        async function admit(schemas) {
          const doc = {
            openapi: "3.0.4",
            info: { version: "1", title: "test" },
            paths: {
              "/items": { get: { responses: { 200: { description: "ok" } } } },
            },
            components: { schemas },
          };
          const text =
            format === "json"
              ? JSON.stringify(doc)
              : Object.entries(doc)
                  .map(([k, v]) => k + ": " + JSON.stringify(v))
                  .join("\n");
          writeFileSync(rootFile, text);
          const expectedRawDigest =
            "sha256:" + createHash("sha256").update(text).digest("hex");
          return captureOriginal({
            projectRoot,
            rootFile,
            expectedRawDigest,
            evidence: [],
          });
        }
        const data = { $ref: "other.json", pattern: "[" };
        const result = await admit({
          A: {
            example: data,
            default: data,
            enum: [data],
            properties: { $ref: { type: "string" } },
          },
        });
        expect(result.ok).toBe(true);
        expect(result.value.json.components.schemas.A.default).toEqual(data);
        for (const bad of [
          { "bad/name": { pattern: "[" } },
          { "bad/name": {} },
          { A: { pattern: "[" } },
          { A: { items: { $ref: "#/components/schemas/A", "x-note": true } } },
        ]) {
          expect((await admit(bad)).diagnostics[0].code).toBe(
            "OAS_ORIGINAL_INVALID",
          );
        }
      }
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  },
  30000,
);

test("form checks bound edges and repeated expanded prefixes without resolving targets", () => {
  const ref = { $ref: "#" };
  const schemas = { A: { oneOf: Array(10000).fill(ref) } };
  expect(validForms({ components: { schemas } })).toBe(true);
  schemas.A.oneOf.push(ref);
  expect(validForms({ components: { schemas } })).toBe(false);
  expect(
    validForms({
      components: {
        schemas: { ["x".repeat(10000)]: { oneOf: Array(900).fill(ref) } },
      },
    }),
  ).toBe(false);
});
