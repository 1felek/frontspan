import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  ceilings,
  importPinnedSwaggerOffline,
  importSwaggerOffline,
} from "../../src/resolve/index.js";

const { touches, launches, injected } = vi.hoisted(() => ({
  touches: [],
  launches: [],
  injected: { current: undefined, missingDraft4: false, workerPaths: null },
}));
vi.mock("node:child_process", async (importOriginal) => {
  const child = await importOriginal();
  return {
    ...child,
    spawnSync(command, args, options) {
      launches.push({ command, args, options });
      const fault = injected.current;
      if (fault && command === sandbox && isWorker(args.at(-2))) {
        // Replace the worker entry point and format, not the sandbox or supervisor.
        const actualOptions =
          fault.timeout === undefined
            ? options
            : { ...options, timeout: fault.timeout };
        const result = child.spawnSync(
          command,
          [...args.slice(0, -2), "--eval", fault.script],
          actualOptions,
        );
        fault.runs.push({ result, options });
        return result;
      }
      const workerPaths = injected.workerPaths;
      if (workerPaths && command === sandbox && isWorker(args.at(-2))) {
        const readFlag = "--allow-fs-read=";
        args = args.map((arg) => {
          if (!arg.startsWith(readFlag)) return workerPaths.get(arg) ?? arg;
          const replacement = workerPaths.get(arg.slice(readFlag.length));
          return replacement ? readFlag + replacement : arg;
        });
      }
      return child.spawnSync(command, args, options);
    },
  };
});
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal();
  const observe =
    (method) =>
    (path, ...args) => {
      touches.push(path);
      return method(path, ...args);
    };
  const realpathSync = observe((path, ...args) => {
    if (
      injected.missingDraft4 &&
      String(path).endsWith("/draft-04.schema.json")
    ) {
      throw Object.assign(new Error("Missing trusted test artifact"), {
        code: "ENOENT",
      });
    }
    return fs.realpathSync(path, ...args);
  });
  realpathSync.native = observe(fs.realpathSync.native);
  // Observe parent-side source access; delegate all operations to the real filesystem.
  return {
    ...fs,
    realpathSync,
    readFileSync: observe(fs.readFileSync),
    lstatSync: observe(fs.lstatSync),
    openSync: observe(fs.openSync),
  };
});

const sandbox = "/usr/bin/sandbox-exec";
const reviewedProfile =
  "(version 1) (allow default) (deny network*) (deny file-write*)";

function canExecuteProfile() {
  if (process.platform !== "darwin") return false;
  // Probe host capability independently; a broken production launch must fail the tests.
  const probe = spawnSync(sandbox, ["-p", reviewedProfile, "/usr/bin/true"], {
    encoding: "utf8",
    timeout: 2_000,
  });
  if (probe.status === 0) return true;
  if (
    ["ENOENT", "EACCES", "EPERM"].includes(probe.error?.code) ||
    /sandbox_apply: (?:Operation not permitted|Permission denied)/u.test(
      probe.stderr ?? "",
    )
  ) {
    return false;
  }
  throw new Error("Unexpected macOS sandbox capability probe failure", {
    cause: probe.error ?? probe.stderr,
  });
}

const hasSandbox = canExecuteProfile();
const isWorker = (arg) => /(?:^|\/)swagger-worker\.mjs$/u.test(arg);
const workerLaunches = () =>
  launches.filter(({ args }) => args?.some(isWorker));
const sentToValidator = (bytes) =>
  workerLaunches().some(({ options }) =>
    options.input.subarray(4).equals(bytes),
  );
const fixtures = fileURLToPath(
  new URL("../../../../fixtures/", import.meta.url),
);
const versions = [
  ["3.0.3", "contracts/catalog-order/openapi-3.0.json"],
  ["3.1.0", "contracts/catalog-order/openapi-3.1.json"],
  ["3.2.0", "contracts/edge-cases/unsupported-dialect.openapi-3.2.json"],
];
const digest = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const original = (paths = {}) => ({
  swagger: "2.0",
  info: { title: "Synthetic", version: "1" },
  paths,
});
const withRef = ($ref) =>
  original({
    "/item": {
      get: { responses: { 200: { description: "Item", schema: { $ref } } } },
    },
  });

let directory;
let rootFile;
const request = (overrides = {}) => ({
  resourceId: "catalog",
  rootFile,
  allowedRoots: [],
  ...overrides,
});
const grant = () => [{ id: "fixtures", directory }];
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value));

function terminal(result, code, phase) {
  expect(result).toEqual({
    ok: false,
    diagnostics: [
      expect.objectContaining({
        code,
        severity: "error",
        ...(phase && { phase }),
      }),
    ],
  });
  expect(JSON.stringify(result)).not.toContain(directory);
}

beforeEach(() => {
  directory = realpathSync.native(
    mkdtempSync(join(tmpdir(), "frontspan-swagger-production-")),
  );
  rootFile = join(directory, "catalog.json");
  touches.length = 0;
  launches.length = 0;
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

test.skipIf(hasSandbox)(
  "fails closed before source access on hosts without the macOS profile (including Linux)",
  async () => {
    writeJson(rootFile, original());
    terminal(
      await importSwaggerOffline(request({ allowedRoots: grant() })),
      "OAS_VALIDATOR_UNAVAILABLE",
    );
    expect(touches).toEqual([]);
    expect(workerLaunches()).toEqual([]);
  },
);

describe.skipIf(!hasSandbox)(
  "production Swagger validation in a real macOS child",
  () => {
    test("requires a pin before I/O, and checks the captured bytes before decode and worker dispatch", () => {
      writeFileSync(rootFile, "{");
      const wrongPin = digest("{}");
      terminal(
        importPinnedSwaggerOffline(request(), undefined),
        "OAS_RAW_PIN_REQUIRED",
        "load",
      );
      expect(touches).toEqual([]);
      expect(launches).toEqual([]);
      terminal(
        importPinnedSwaggerOffline(request(), wrongPin),
        "OAS_RAW_PIN_MISMATCH",
        "load",
      );
      expect(workerLaunches()).toEqual([]);

      const bytes = Buffer.from(JSON.stringify(original()));
      writeFileSync(rootFile, bytes);
      expect(
        importPinnedSwaggerOffline(request(), digest(bytes)),
      ).toMatchObject({ ok: true });
      expect(workerLaunches()).toHaveLength(1);
      expect(sentToValidator(bytes)).toBe(true);
    });

    test("never grants a second document, even with extra reference-root fields", () => {
      const target = join(directory, "other.json");
      writeJson(target, { type: "string" });
      const bytes = Buffer.from(JSON.stringify(withRef("other.json")));
      writeFileSync(rootFile, bytes);
      terminal(
        importPinnedSwaggerOffline(
          request({ allowedRoots: grant() }),
          digest(bytes),
        ),
        "REF_FORBIDDEN",
      );
      expect(touches).not.toContain(target);
      expect(sentToValidator(bytes)).toBe(true);
    });

    test("uses the sandbox and Node permissions for the real worker launch", async () => {
      writeJson(rootFile, original());
      expect(await importSwaggerOffline(request())).toMatchObject({ ok: true });

      // The supervisor may first launch a worker with its own readiness fixture.
      const { command, args, options } = workerLaunches().at(-1);
      expect(command).toBe(sandbox);
      const [profileFlag, profile, executable] = args;
      expect(profileFlag).toBe("-p");
      expect(realpathSync.native(executable)).toBe(
        realpathSync.native(process.execPath),
      );
      const launchPrefix = args.slice(0, args.findIndex(isWorker));
      expect(launchPrefix).toContain("--permission");
      function runProbe(prefix, script, target) {
        const child = spawnSync(
          command,
          [...prefix, "--input-type=module", "--eval", script, "--", target],
          {
            encoding: "utf8",
            timeout: 2_000,
            env: options.env,
            cwd: options.cwd,
          },
        );
        expect(child.error).toBeUndefined();
        expect(child.status, child.stderr).toBe(0);
        return child.stdout.trim();
      }

      // Reuse the actual worker's Node flags, but run a trusted read probe instead.
      const blockedRead = runProbe(
        launchPrefix,
        `
        import { readFileSync } from "node:fs";
        try {
          readFileSync(process.argv[1]);
          console.log("unexpected read");
        } catch (error) {
          console.log(error.code, error.permission);
        }
      `,
        rootFile,
      );
      expect(blockedRead).toBe("ERR_ACCESS_DENIED FileSystemRead");
      const blockedChild = runProbe(
        launchPrefix,
        `
        import { spawnSync } from "node:child_process";
        try {
          spawnSync("/usr/bin/true");
          console.log("unexpected child");
        } catch (error) {
          console.log(error.code, error.permission);
        }
      `,
        rootFile,
      );
      expect(blockedChild).toBe("ERR_ACCESS_DENIED ChildProcess");

      for (const frame of [
        Buffer.from([0, 0, 0]),
        Buffer.from([0, 0, 0, 1]),
        Buffer.alloc(4 + 1024 ** 2 + 1),
      ]) {
        const result = spawnSync(command, args, { ...options, input: frame });
        expect(result.status).toBe(1);
        expect(result.stdout.byteLength).toBe(0);
        expect(result.stderr.byteLength).toBe(0);
      }

      // Reuse the launched profile without Node permissions, so only the OS
      // sandbox can deny the write and the loopback bind.
      const blockedOS = runProbe(
        [profileFlag, profile, executable],
        `
        import { writeFileSync } from "node:fs";
        import { createServer } from "node:net";
        try {
          writeFileSync(process.argv[1], "synthetic");
          console.log("unexpected write");
        } catch (error) {
          console.log("write", error.code);
        }
        const server = createServer();
        server.once("error", (error) => console.log("listen", error.code));
        server.listen(0, "127.0.0.1", () => {
          console.log("unexpected listen");
          server.close();
        });
      `,
        join(directory, "sandbox-write.txt"),
      );
      expect(blockedOS.split("\n")).toEqual([
        expect.stringMatching(/^write (?:EACCES|EPERM)$/u),
        expect.stringMatching(/^listen (?:EACCES|EPERM)$/u),
      ]);
    });

    test("fails before accessing the source when the trusted Draft 4 asset is missing", async () => {
      writeJson(rootFile, original());
      injected.missingDraft4 = true;
      try {
        terminal(
          await importSwaggerOffline(request()),
          "OAS_VALIDATOR_UNAVAILABLE",
        );
        expect(touches).not.toContain(rootFile);
        expect(workerLaunches()).toEqual([]);
      } finally {
        injected.missingDraft4 = false;
      }
    });

    test("reports same-size corruption of either physical schema as a redacted worker error", async () => {
      writeJson(rootFile, original());
      expect(await importSwaggerOffline(request())).toMatchObject({ ok: true });

      // Relocate only the worker's workspace paths into disposable fixtures.
      // Never modify the staged schemas shared by other test processes.
      const { args } = workerLaunches().at(-1);
      const worker = args.at(-2);
      const packages = resolve(dirname(worker), "../../..");
      const readFlag = "--allow-fs-read=";
      const workerPaths = new Map();
      for (const arg of args.filter((value) => value.startsWith(readFlag))) {
        const source = arg.slice(readFlag.length);
        if (!source.startsWith(`${packages}/`)) continue;
        const target = join(
          directory,
          "worker-fixture",
          source.slice(packages.length + 1),
        );
        mkdirSync(dirname(target), { recursive: true });
        if (statSync(source).isDirectory()) {
          symlinkSync(realpathSync(source), target, "dir");
        } else {
          copyFileSync(source, target);
        }
        workerPaths.set(source, target);
      }

      injected.workerPaths = workerPaths;
      try {
        expect(await importSwaggerOffline(request())).toMatchObject({
          ok: true,
        });
        for (const file of [
          "draft-04.schema.json",
          "swagger-2.0.schema.json",
        ]) {
          const target = workerPaths.get(join(dirname(worker), file));
          const valid = readFileSync(target);
          const corrupt = Buffer.from(valid);
          // Replace one indentation space with a tab: valid JSON, wrong bytes.
          const whitespace = corrupt.indexOf(0x20);
          expect(whitespace).toBeGreaterThan(0);
          corrupt[whitespace] = 0x09;
          expect(JSON.parse(corrupt)).toEqual(JSON.parse(valid));
          writeFileSync(target, corrupt);
          expect(await importSwaggerOffline(request())).toStrictEqual({
            ok: false,
            diagnostics: [
              {
                code: "OAS_VALIDATOR_WORKER",
                phase: "parse",
                severity: "error",
                message: "The Swagger validator worker failed.",
              },
            ],
          });
          writeFileSync(target, valid);
        }
        expect(await importSwaggerOffline(request())).toMatchObject({
          ok: true,
        });
      } finally {
        injected.workerPaths = null;
      }
    });

    test("keeps original Swagger format and JSON equality assertions", async () => {
      const schema = {
        ...original(),
        info: { ...original().info, contact: { email: "api@example.invalid" } },
        definitions: {
          Model: { enum: [{}, []] },
          Pattern: { type: "string", pattern: "[" },
        },
      };
      writeJson(rootFile, schema);
      expect(await importSwaggerOffline(request())).toMatchObject({ ok: true });

      for (const invalid of [
        {
          ...schema,
          info: { ...schema.info, contact: { email: "not-an-email" } },
        },
        {
          ...schema,
          info: {
            ...schema.info,
            contact: { url: "https://example.invalid/%XX" },
          },
        },
        {
          ...schema,
          definitions: {
            Model: {
              enum: [
                { a: 1, b: 2 },
                { b: 2, a: 1 },
              ],
            },
          },
        },
      ]) {
        writeJson(rootFile, invalid);
        terminal(await importSwaggerOffline(request()), "OAS_ORIGINAL_INVALID");
      }
    });

    test("validates original Swagger JSON and YAML with equal symbolic graphs and distinct raw digests", async () => {
      const jsonPath = join(
        fixtures,
        "contracts/catalog-order/swagger-2.0.json",
      );
      const yamlPath = join(
        fixtures,
        "contracts/catalog-order/swagger-2.0.yaml",
      );
      const json = readFileSync(jsonPath);
      const yaml = readFileSync(yamlPath);
      const results = [];
      for (const [file, raw] of [
        [jsonPath, json],
        [yamlPath, yaml],
      ]) {
        const result = await importSwaggerOffline(request({ rootFile: file }));
        expect(result).toMatchObject({
          ok: true,
          diagnostics: [],
          value: {
            dialect: "2.0",
            rootDocumentId: "root",
            documents: { root: { rawDigest: digest(raw) } },
          },
        });
        const { args, options } = workerLaunches().at(-1);
        expect(args.at(-1)).toBe(file === jsonPath ? "json" : "yaml");
        expect(options.input.readUInt32BE(0)).toBe(raw.length);
        expect(options.input.subarray(4)).toEqual(raw);
        const { documents, ...graph } = result.value;
        results.push({ ...graph, document: documents.root.json });
      }
      const [jsonGraph, yamlGraph] = results;
      expect(yamlGraph).toEqual(jsonGraph);
      expect(jsonGraph.document).toEqual(JSON.parse(json.toString("utf8")));
      expect(jsonGraph.refs).toContainEqual({
        fromDocumentId: "root",
        fromPointer: "/definitions/Category/properties/children/items/$ref",
        toDocumentId: "root",
        toPointer: "/definitions/Category",
      });
      expect(digest(json)).not.toBe(digest(yaml));
    });

    test("rejects an original with a missing response description before following its granted reference", async () => {
      const model = join(directory, "model.json");
      writeJson(model, { type: "string" });
      const invalid = withRef("./model.json");
      delete invalid.paths["/item"].get.responses[200].description;
      writeJson(rootFile, invalid);
      terminal(
        await importSwaggerOffline(request({ allowedRoots: grant() })),
        "OAS_ORIGINAL_INVALID",
        "parse",
      );
      expect(touches).not.toContain(model);
    });

    test.each(versions)(
      "rejects a root OpenAPI %s document without upgrading it",
      async (_version, file) => {
        const path = resolve(fixtures, file);
        terminal(
          await importSwaggerOffline(request({ rootFile: path })),
          "OAS_UNSUPPORTED_DIALECT",
          "parse",
        );
        expect(sentToValidator(readFileSync(path))).toBe(false);
      },
    );

    test.each(versions)(
      "rejects a referenced full OpenAPI %s document",
      async (_version, file) => {
        const model = join(directory, "model.json");
        const raw = readFileSync(resolve(fixtures, file));
        writeFileSync(model, raw);
        writeJson(
          rootFile,
          withRef("./model.json#/components/schemas/CatalogItem"),
        );
        terminal(
          await importSwaggerOffline(request({ allowedRoots: grant() })),
          "OAS_UNSUPPORTED_DIALECT",
          "resolve",
        );
        expect(sentToValidator(raw)).toBe(false);
      },
    );

    test.each([
      ["#/definitions/Name%GG", "REF_INVALID"],
      ["https://example.invalid/model.json", "REF_FORBIDDEN"],
    ])(
      "rejects the reference %s after structural validation",
      async (ref, code) => {
        writeJson(rootFile, withRef(ref));
        terminal(await importSwaggerOffline(request()), code, "resolve");
      },
    );

    test("requires a caller grant for a local schema and preserves the original reference", async () => {
      const ref = "./model.yaml";
      const model = join(directory, "model.yaml");
      const modelBytes = "type: string\n";
      writeFileSync(model, modelBytes);
      writeJson(rootFile, withRef(ref));
      terminal(
        await importSwaggerOffline(request()),
        "REF_FORBIDDEN",
        "resolve",
      );
      expect(touches).not.toContain(model);
      const modelId = JSON.stringify(["local", "fixtures", "model.yaml"]);
      const result = await importSwaggerOffline(
        request({ allowedRoots: grant() }),
      );
      expect(result).toMatchObject({
        ok: true,
        diagnostics: [],
        value: {
          documents: {
            root: { json: withRef(ref) },
            [modelId]: {
              json: { type: "string" },
              rawDigest: digest(modelBytes),
            },
          },
          refs: [
            {
              fromDocumentId: "root",
              fromPointer: "/paths/~1item/get/responses/200/schema/$ref",
              toDocumentId: modelId,
              toPointer: "",
            },
          ],
        },
      });
    });

    test("validates a granted full Swagger document separately from its schema target", async () => {
      const ref = "./model.json#/definitions/Item";
      const model = join(directory, "model.json");
      const full = { ...original(), definitions: { Item: { type: "string" } } };
      writeJson(rootFile, withRef(ref));
      writeJson(model, full);
      const input = request({ allowedRoots: grant() });
      expect(await importSwaggerOffline(input)).toMatchObject({ ok: true });
      // Keep the target valid and break only the enclosing Swagger document.
      writeJson(model, { ...full, info: { title: "Missing version" } });
      terminal(
        await importSwaggerOffline(input),
        "REF_DOCUMENT_VALIDATION",
        "resolve",
      );
    });

    test("charges the lower document byte limit to original bytes, including whitespace", async () => {
      const raw = JSON.stringify(original()) + " ".repeat(256);
      const bytes = Buffer.byteLength(raw);
      writeFileSync(rootFile, raw);
      const atLimit = await importSwaggerOffline(
        request({ limits: { documentBytes: bytes } }),
      );
      expect(atLimit).toMatchObject({
        ok: true,
        value: { documents: { root: { rawDigest: digest(raw) } } },
      });
      terminal(
        await importSwaggerOffline(
          request({ limits: { documentBytes: bytes - 1 } }),
        ),
        "REF_LIMIT",
        "load",
      );
    });

    test("admits the exact production byte ceiling and stops one-over before launching the validator", async () => {
      const text = JSON.stringify(original());
      const atLimit =
        text + " ".repeat(ceilings.documentBytes - Buffer.byteLength(text));
      writeFileSync(rootFile, atLimit);
      expect(await importSwaggerOffline(request())).toMatchObject({
        ok: true,
        value: { documents: { root: { rawDigest: digest(atLimit) } } },
      });
      expect(workerLaunches()).toHaveLength(1);
      launches.length = 0;
      writeFileSync(rootFile, atLimit + " ");
      terminal(await importSwaggerOffline(request()), "REF_LIMIT", "load");
      expect(workerLaunches()).toHaveLength(0);
    });

    test("charges the lower node limit to the original document, including vendor extensions", async () => {
      writeJson(rootFile, {
        ...original(),
        "x-labels": Array(8).fill("synthetic"),
      });
      const nodes = 15; // Six original nodes, one array node and eight strings.
      expect(
        await importSwaggerOffline(request({ limits: { nodes } })),
      ).toMatchObject({ ok: true });
      terminal(
        await importSwaggerOffline(request({ limits: { nodes: nodes - 1 } })),
        "OAS_NODES",
        "parse",
      );
    });

    test(
      "validates 3,200 real operations near the raw-byte ceiling",
      { timeout: 20_000 },
      async () => {
        const paths = Object.fromEntries(
          Array.from({ length: 3_200 }, (_, n) => [
            `/items/${n}`,
            {
              get: {
                operationId: `item${n}`,
                responses: {
                  200: {
                    description: "Synthetic catalog response. ".repeat(5),
                    schema: {
                      type: "object",
                      properties: {
                        id: { type: "integer" },
                        label: { type: "string" },
                      },
                    },
                  },
                },
              },
            },
          ]),
        );
        const raw = JSON.stringify(original(paths));
        const bytes = Buffer.byteLength(raw);
        expect(bytes).toBeGreaterThan(ceilings.documentBytes * 0.95);
        expect(bytes).toBeLessThanOrEqual(ceilings.documentBytes);
        writeFileSync(rootFile, raw);
        const result = await importSwaggerOffline(request());
        expect(result).toMatchObject({
          ok: true,
          diagnostics: [],
          value: { documents: { root: { rawDigest: digest(raw) } } },
        });
        expect(
          Object.keys(result.value.documents.root.json.paths),
        ).toHaveLength(3_200);
      },
    );
  },
);

describe.skipIf(!hasSandbox)(
  "real macOS supervisor with synthetic fault children (not validator workloads)",
  () => {
    const marker = "synthetic-private-child-output";
    const success = "1\n";
    const emitSuccess = `process.stdout.write(${JSON.stringify(success)})`;
    const emitMarker = `process.stderr.write(${JSON.stringify(marker)})`;

    function runFault(script, code, timeout) {
      writeJson(rootFile, original());
      const fault = { script, timeout, runs: [] };
      injected.current = fault;
      let result;
      try {
        result = importSwaggerOffline(request());
      } finally {
        injected.current = undefined;
      }
      terminal(result, code, "parse");
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(marker);
      expect(serialized).not.toContain(JSON.stringify(success).slice(1, -1));
      expect(fault.runs).toHaveLength(1);
      return fault.runs[0];
    }

    test("kills a child that crosses the combined native pipe cap while each stream is below it", () => {
      const { result, options } = runFault(
        `
      ${emitSuccess};
      ${emitMarker};
      const chunk = Buffer.alloc(16 * 1024, "x");
      // Offer more than 1 MiB, but neither stream should reach the native cap.
      let rounds = 40;
      function writePair() {
        // Give the parent time to kill the child if the final writes race its exit.
        if (rounds-- === 0) return setTimeout(() => {}, 1000);
        process.stdout.write(chunk, () => process.stderr.write(chunk, writePair));
      }
      writePair();
    `,
        "OAS_VALIDATOR_OUTPUT",
      );
      const nativeCap = 512 * 1024;
      expect(options.maxBuffer).toBe(nativeCap);
      expect(result.error?.code).toBe("ENOBUFS");
      expect(result.signal).toBe("SIGKILL");
      expect(result.stdout.subarray(0, success.length).toString()).toBe(
        success,
      );
      expect(result.stderr.subarray(0, marker.length).toString()).toBe(marker);
      expect(result.stdout.length).toBeLessThan(nativeCap);
      expect(result.stderr.length).toBeLessThan(nativeCap);
      const retained = result.stdout.length + result.stderr.length;
      expect(retained).toBeGreaterThan(nativeCap);
      expect(retained).toBeLessThanOrEqual(1024 ** 2);
    });

    test("rejects an exact success frame from a nonzero exit without inducing a crash", () => {
      const { result } = runFault(
        `process.stdout.write(${JSON.stringify(success)}, () => process.exit(23));`,
        "OAS_VALIDATOR_WORKER",
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(23);
      expect(result.signal).toBeNull();
      expect(result.stdout.toString()).toBe(success);
      expect(result.stderr).toHaveLength(0);
    });

    test("rejects trailing IPC data after a success prefix even on a clean exit", () => {
      const { result } = runFault(
        `process.stdout.write(${JSON.stringify(success + marker)});`,
        "OAS_VALIDATOR_IPC",
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stdout.toString()).toBe(success + marker);
      expect(result.stderr).toHaveLength(0);
    });

    test("kills a stalled child using the real native watchdog shortened to 1.5 s for this test", () => {
      const { result, options } = runFault(
        `
      ${emitSuccess};
      ${emitMarker};
      setInterval(() => {}, 60_000);
    `,
        "OAS_VALIDATOR_TIMEOUT",
        1_500,
      );
      expect(options.timeout).toBe(14_750);
      expect(result.error?.code).toBe("ETIMEDOUT");
      expect(result.signal).toBe("SIGKILL");
      expect(result.stdout.toString()).toBe(success);
      expect(result.stderr.toString()).toBe(marker);
    });
  },
);
