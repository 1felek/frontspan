import { Buffer } from "node:buffer";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { expect, test } from "vitest";
import { createValidator } from "../preflight/oas30/validator.mjs";
import { compileSchema } from "../preflight/oas30/adapter.mjs";

const mac = process.platform === "darwin";
const minimal = {
  openapi: "3.0.4",
  info: { title: "Synthetic", version: "1" },
  paths: {},
};
const frame = (value = minimal) => ({
  format: "json",
  bytes: Buffer.from(JSON.stringify(value)),
});
const schema = (value) =>
  frame({ ...minimal, components: { schemas: { A: value } } });

test("verified trusted assets close and meta-validate without an authored document", () => {
  expect(typeof compileSchema()).toBe("function");
});

test.skipIf(mac)("no unsandboxed fallback", () => {
  expect(createValidator).toThrow(
    expect.objectContaining({ code: "OAS_VALIDATOR_UNAVAILABLE" }),
  );
});

test.runIf(mac)(
  "isolated original input, instance-local formats and structural assertions",
  () => {
    const validate = createValidator();
    expect(validate(frame())).toBe(true);
    expect(
      validate({
        bytes: Buffer.from(
          'openapi: 3.0.3\ninfo: {title: Synthetic, version: "1"}\npaths: {}\n',
        ),
        format: "yaml",
      }),
    ).toBe(true);
    expect(validate(frame({ ...minimal, openapi: "3.0.5" }))).toBe(false);
    expect(validate(frame({ ...minimal, info: undefined }))).toBe(false);
    expect(
      validate({ format: "json", bytes: Buffer.alloc(1024 ** 2 + 1) }),
    ).toBe(false);
    expect(() => validate({ format: "xml", bytes: Buffer.alloc(1) })).toThrow(
      expect.objectContaining({ code: "OAS_VALIDATOR_IPC" }),
    );
    for (const [termsOfService, expected] of [
      ["", true],
      ["#part", true],
      ["../a:b", true],
      ["urn:a", true],
      ["1:a", false],
      ["//[:::]/", false],
      ["%FG", false],
    ]) {
      expect(
        validate(
          frame({ ...minimal, info: { ...minimal.info, termsOfService } }),
        ),
        termsOfService,
      ).toBe(expected);
    }
    for (const [value, expected] of [
      [{ multipleOf: 0 }, false],
      [{ multipleOf: 0.5 }, true],
      [{ xml: { namespace: "relative" } }, false],
      [{ xml: { namespace: "urn:example" } }, true],
      [{ pattern: "[" }, false],
      [{ pattern: "a".repeat(4096) }, true],
      [{ pattern: "a".repeat(4097) }, false],
      [{ pattern: "(a+)+$", example: "a".repeat(10000) + "!" }, true],
      [{ $ref: "#/components/schemas/Unresolved" }, true],
      [{ toString: "inherited" }, false],
    ])
      expect(validate(schema(value))).toBe(expected);
    expect(
      validate(
        frame({
          ...minimal,
          tags: [
            { name: "a", description: "x" },
            { description: "x", name: "a" },
          ],
        }),
      ),
    ).toBe(false);
  },
  30000,
);

test.runIf(mac)(
  "the worker also checks typed forms after schema validation",
  () => {
    const validate = createValidator();
    const ref = { $ref: "#/components/schemas/A" };
    expect(validate(schema(ref))).toBe(true);
    expect(validate(schema({ ...ref, description: "sibling" }))).toBe(false);
  },
);

// Exercise physical substitutions in a disposable sibling, never edit the
// reviewed inputs, relax the profile, or inject an alternate launch function.
async function isolatedCopy(probe) {
  const source = fileURLToPath(new URL("../preflight/oas30/", import.meta.url));
  const dir = mkdtempSync(join(source, "../oas30-test-"));
  try {
    for (const name of [
      "assets",
      "validator.mjs",
      "worker.mjs",
      "assets.mjs",
      "adapter.mjs",
      "decode.mjs",
      "forms.mjs",
    ])
      cpSync(join(source, name), join(dir, name), { recursive: true });
    const mod = await import(
      /* @vite-ignore */ pathToFileURL(join(dir, "validator.mjs")).href
    );
    await probe(dir, mod.createValidator());
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

test.runIf(mac)(
  "rechecks exact OAI bytes, authoring license and attribution in each worker",
  () =>
    isolatedCopy((dir, validate) => {
      expect(validate(frame())).toBe(true);
      for (const name of ["oas30.schema", "LICENSE", "NOTICE"]) {
        const path = join(dir, "assets", name);
        const bytes = readFileSync(path);
        const changed = Buffer.from(bytes);
        changed[changed.length - 1] ^= 1;
        for (const replacement of [
          null,
          bytes.subarray(1),
          changed,
          Buffer.concat([bytes, Buffer.from(" ")]),
        ]) {
          if (replacement === null) unlinkSync(path);
          else writeFileSync(path, replacement);
          expect(() => validate(frame())).toThrow(
            expect.objectContaining({ code: "OAS_VALIDATOR_WORKER" }),
          );
        }
        writeFileSync(path, bytes);
      }
      expect(validate(frame())).toBe(true);
    }),
  30000,
);

test.runIf(mac)(
  "trusted identity, inventories, closure and Draft 4 assertions are independent of the digest",
  () =>
    isolatedCopy((dir, validate) => {
      // Inject one post-verification fault into a disposable module. Keep the
      // actual pinned bytes, supervisor, worker and schema checks unchanged.
      const path = join(dir, "assets.mjs");
      const original = readFileSync(path, "utf8");
      const renamed = original.replace(
        "export function loadSchemas()",
        "function verifiedSchemas()",
      );
      expect(renamed).not.toBe(original);
      for (const fault of [
        'schema.id = "urn:changed"',
        "schema.definitions.Info.unknownAssertion = true",
        "delete schema.properties.openapi.pattern",
        'schema.definitions.Info.properties.termsOfService.format = "unknown"',
        'schema.definitions.Info.properties.termsOfService.format = "uri"',
        'schema.properties.info.$ref = "#/definitions/Missing"',
        'schema.properties.info.$ref = "https://example.invalid/schema"',
        "schema.required = []",
        'schema.properties.openapi.pattern = "["',
      ]) {
        writeFileSync(
          path,
          renamed +
            "\nexport function loadSchemas(){const {schema, meta} = verifiedSchemas();" +
            fault +
            "; return {schema, meta};}\n",
        );
        expect(() => validate(frame()), fault).toThrow(
          expect.objectContaining({ code: "OAS_VALIDATOR_WORKER" }),
        );
      }
      writeFileSync(path, original);
      expect(validate(frame())).toBe(true);
    }),
  30000,
);

function checkDenial(dir, validate, body) {
  // The real worker rejects this frame. Only an observed denial should flip it.
  const input = frame({});
  expect(validate(input)).toBe(false);
  writeFileSync(
    join(dir, "worker.mjs"),
    'import process from "node:process"; for await (const chunk of process.stdin) {}\n' +
      body,
  );
  expect(validate(input)).toBe(true);
}

test.runIf(mac)("OAS 3.0 launch denies a synthetic file write", () =>
  isolatedCopy((dir, validate) => {
    checkDenial(
      dir,
      validate,
      `
      import { writeFileSync } from "node:fs";
      try {
        writeFileSync(new URL("./synthetic.txt", import.meta.url), "synthetic", { flag: "wx" });
        process.stdout.write("0\\n");
      } catch (error) {
        if (error.code !== "ERR_ACCESS_DENIED" || error.permission !== "FileSystemWrite") throw error;
        process.stdout.write("1\\n");
      }
    `,
    );
    expect(existsSync(join(dir, "synthetic.txt"))).toBe(false);
  }),
);

test.runIf(mac)("OAS 3.0 launch denies an ephemeral loopback bind", () =>
  isolatedCopy((dir, validate) => {
    checkDenial(
      dir,
      validate,
      `
      import { createServer } from "node:net";
      const server = createServer();
      // Node 26 throws from async listen setup before the OS bind.
      if (process.versions.node.startsWith("26.")) {
        process.once("uncaughtException", (error) => {
          if (error.code !== "ERR_ACCESS_DENIED" || error.permission !== "Net") throw error;
          process.stdout.write("1\\n");
        });
      } else {
        server.once("error", (error) => {
          if (error.syscall !== "listen" || !["EPERM", "EACCES"].includes(error.code)) throw error;
          process.stdout.write("1\\n");
        });
      }
      server.listen(0, "127.0.0.1", () => {
        server.close();
        process.stdout.write("0\\n");
      });
    `,
    );
  }),
);

test.runIf(mac)(
  "restricted reads, redacted worker failures and bounded verdict protocol",
  () =>
    isolatedCopy((dir, validate) => {
      const path = join(dir, "worker.mjs");
      const replace = (body) =>
        writeFileSync(
          path,
          'import process from "node:process"; for await (const chunk of process.stdin) {}\n' +
            body,
        );
      replace(`import {readFileSync} from 'node:fs';
 for(const url of ['./validator.mjs','../../src/resolve/swagger-2.0.schema.json','../../../core/dist/index.js','../../../../node_modules/.pnpm/argparse@3.0.4/node_modules/argparse/package.json']){
  try {readFileSync(new URL(url,import.meta.url));process.exit(2);} catch(error){if(error.code!=='ERR_ACCESS_DENIED')throw error;}
 }
 process.stdout.write('1\\n');`);
      expect(validate(frame())).toBe(true);
      for (const [body, code] of [
        ['throw Error("private-detail")', "OAS_VALIDATOR_WORKER"],
        ['process.stdout.write("1\\nprivate-detail")', "OAS_VALIDATOR_IPC"],
        [
          'process.stderr.write("private-detail");process.stdout.write("1\\n")',
          "OAS_VALIDATOR_IPC",
        ],
        ['process.stdout.write("x".repeat(1024**2))', "OAS_VALIDATOR_OUTPUT"],
        ["for(;;){}", "OAS_VALIDATOR_TIMEOUT"],
      ]) {
        replace(body);
        expect(() => validate(frame())).toThrow(
          expect.objectContaining({
            code,
            message: expect.not.stringContaining("private-detail"),
          }),
        );
      }
    }),
  35000,
);
