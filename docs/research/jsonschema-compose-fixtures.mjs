// Prepare only synthetic research files outside the workspace, in a fresh
// caller-selected directory. Never send external contracts to this harness.
import assert from "node:assert/strict";
import { constants, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { URL } from "node:url";
assert(process.argv.length === 3, "Expected a new synthetic-fixture directory");
const directory = resolve(process.argv[2]);
mkdirSync(directory);
const base = () => ({
  swagger: "2.0",
  info: { title: "Synthetic", version: "1.0" },
  paths: {},
});
const ref = (value) => ({
  ...base(),
  paths: {
    "/item": {
      get: {
        operationId: "getItem",
        responses: { 200: { description: "OK", schema: { $ref: value } } },
      },
    },
  },
});
const write = (name, value) =>
  writeFileSync(join(directory, name), JSON.stringify(value), { flag: "wx" });
write("valid-fragment.json", {
  ...ref("#/definitions/Thing"),
  definitions: { Thing: { type: "string" } },
});
write("model.json", { type: "string" });
write("valid-local.json", ref("./model.json"));
write("remote.json", ref("https://example.invalid/model.json"));
write("ungranted.json", ref("./model.json"));
write("bad-escape.json", ref("#/definitions/A%GG"));
write("bad-pointer.json", ref("#/definitions/A~2"));
write("raw-space.json", ref("./bad file.json"));
write("dangling.json", ref("#/definitions/NoSuchThing"));
write("unread.json", { type: "string" });
write("invalid-root.json", {
  ...ref("./unread.json"),
  info: { title: "Missing version" },
});
write("full-valid.json", {
  ...base(),
  definitions: { Thing: { type: "string" } },
});
write("full-invalid.json", {
  ...base(),
  info: { title: "Missing version" },
  definitions: { Thing: { type: "string" } },
});
write("valid-full-ref.json", ref("./full-valid.json#/definitions/Thing"));
write("invalid-full-ref.json", ref("./full-invalid.json#/definitions/Thing"));
write("unsupported.json", {
  openapi: "3.2.0",
  info: { title: "Synthetic", version: "1" },
  paths: {},
});
writeFileSync(
  join(directory, "valid.yaml"),
  "swagger: '2.0'\ninfo:\n  title: Synthetic\n  version: '1.0'\npaths: {}\n",
  { flag: "wx" },
);
writeFileSync(
  join(directory, "invalid.yaml"),
  "swagger: '2.0'\ninfo:\n  title: Synthetic\npaths: {}\n",
  { flag: "wx" },
);
for (const name of ["swagger-2.0.json", "swagger-2.0.yaml"]) {
  copyFileSync(
    new URL("../../fixtures/contracts/catalog-order/" + name, import.meta.url),
    join(directory, "catalog-" + name),
    constants.COPYFILE_EXCL,
  );
}
