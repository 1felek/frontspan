import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { expect, it } from "vitest";

it("compiles and runs a strict ESM service consumer through the private package root", () => {
  const root = new URL("../../../package.json", import.meta.url);
  const require = createRequire(root);
  const pkgJson = new URL("../package.json", import.meta.url);
  const tsc = require.resolve("typescript/bin/tsc");
  expect(require("typescript/package.json").version).toBe(
    JSON.parse(readFileSync(root, "utf8")).devDependencies.typescript,
  );
  const temp = mkdtempSync(join(tmpdir(), "frontspan-http-consumer-"));
  const installed = join(temp, "node_modules", "@frontspan", "http");
  const node = (...args) =>
    execFileSync(process.execPath, args, {
      cwd: temp,
      encoding: "utf8",
      timeout: 15_000,
      env: { NODE_DISABLE_COMPILE_CACHE: "1" },
    });
  try {
    mkdirSync(installed, { recursive: true });
    copyFileSync(pkgJson, join(installed, "package.json"));
    node(
      tsc,
      "--project",
      fileURLToPath(new URL("../tsconfig.json", import.meta.url)),
      "--outDir",
      join(installed, "dist"),
    );
    writeFileSync(
      join(temp, "package.json"),
      '{"private":true,"type":"module"}',
    );
    writeFileSync(
      join(temp, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          exactOptionalPropertyTypes: true,
          types: [],
          target: "ES2024",
          module: "NodeNext",
          outDir: "out",
        },
        files: ["service.ts"],
      }),
    );
    writeFileSync(
      join(temp, "service.ts"),
      `
import { bindDirectOperation, type ApiResponse, type ApiError, type RequestOptions } from "@frontspan/http";
// @ts-expect-error Only the root import is available.
import type * as Private from "@frontspan/http/dist/request.js";

type Input = { path: { id: string } };
const read = bindDirectOperation<Input, string>({
  access: "public-direct", origin: "https://api.example.test", method: "GET", path: "/{id}",
  checkInput: (value): value is Input => !!value && typeof (value as Input).path?.id === "string",
  success: { kind: "json", status: 200, checkData: (value): value is string => typeof value === "string" },
}, async (url, options) => {
  if (url !== "https://api.example.test/example" || options?.credentials !== "omit") throw new Error("Unexpected call");
  return new Response('"actual"', { headers: { "content-type": "application/json" } });
});
const options: RequestOptions = { signal: new AbortController().signal };
const data: ApiResponse<string> = await read({ path: { id: "example" } }, options);
if (data.data !== "actual") throw new Error("Wrong response");
const write = bindDirectOperation<{ body: null }>({
  access: "public-direct", origin: "https://api.example.test", method: "POST", path: "/example",
  checkInput: (input): input is { body: null } => !!input && (input as { body?: unknown }).body === null,
  success: { kind: "empty", status: 204 },
}, async () => new Response(null, { status: 204 }));
const empty: void = await write({ body: null });
if (empty !== undefined) throw new Error("Expected no response data");
if (false) {
  // @ts-expect-error The approved call does not accept arbitrary Fetch options.
  void read({ path: { id: "example" } }, { headers: {} });
  // @ts-expect-error Input is checked against the operation's grouped type.
  void read({ id: "example" });
}
try {
  await read({ path: { id: ".." } });
  throw new Error("Expected a rejected request");
} catch (caught) {
  const error = caught as ApiError;
  if (!(caught instanceof Error) || error.code !== "INVALID_INPUT" || error.status !== null) throw caught;
}
`,
    );
    node(tsc, "--project", "tsconfig.json", "--pretty", "false");
    node("--no-strip-types", join(temp, "out", "service.js"));
  } finally {
    rmSync(temp, { force: true, recursive: true });
  }
}, 35_000);
