import { Buffer } from "node:buffer";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { open } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { TextDecoder } from "node:util";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";

const source =
  '{"openapi":"3.0.4","info":{"title":"Synthetic","version":"1"},"paths":{}}';
const digest = (text) =>
  "sha256:" + createHash("sha256").update(text).digest("hex");
const dependencies = ["jsonschema@1.5.0", "js-yaml@5.5.0", "argparse@3.0.4"];
const store = "node_modules/.pnpm";
const manifests = [
  "packages/openapi",
  "packages/core",
  ...dependencies.map((id) =>
    join(store, id, "node_modules", id.split("@")[0]),
  ),
];
const resource = "frontspan/resources/items.json";
const endpoint = "frontspan/endpoints/items/list.json";
const environment = "frontspan/environments/dev.json";

// Copy the runtime layout, including pnpm's relative links. Never link a
// grant to a checkout or cache inode, even for the non-destructive cases.
function supervisor(root) {
  const repo = resolve(import.meta.dirname, "../../..");
  for (const path of [
    "packages/openapi/package.json",
    "packages/openapi/preflight/oas30",
    "packages/openapi/src/resolve",
    "packages/core/package.json",
    "packages/core/dist",
    ...dependencies.map((id) => join(store, id)),
  ]) {
    fs.cpSync(join(repo, path), join(root, path), {
      recursive: true,
      verbatimSymlinks: true,
    });
  }
  const modules = join(root, "packages/openapi/node_modules");
  fs.mkdirSync(join(modules, "@frontspan"), { recursive: true });
  fs.symlinkSync(join(root, "packages/core"), join(modules, "@frontspan/core"));
  for (const name of ["jsonschema", "js-yaml"])
    fs.symlinkSync(
      join(
        root,
        manifests.find((path) => path.endsWith("/" + name)),
      ),
      join(modules, name),
    );
  return createRequire(import.meta.url)(
    join(root, "packages/openapi/preflight/oas30/capture.mjs"),
  ).captureOriginal;
}

function project(projectRoot, installed = "installed", path = "items.json") {
  function put(path, value) {
    const file = join(projectRoot, path);
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  }
  const pin = { package: "@synthetic/offline", version: "1.0.0" };
  const preset = { schemaVersion: 1, defaults: {}, policy: {} };
  put("frontspan.config.json", {
    schemaVersion: 1,
    project: { name: "synthetic" },
    presets: [pin],
  });
  put(resource, {
    schemaVersion: 1,
    id: "items",
    kind: "http",
    contract: { kind: "file", path },
  });
  put(endpoint, {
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
  put(join(installed, "package.json"), {
    name: pin.package,
    version: pin.version,
    exports: { "./frontspan-preset.json": "./frontspan-preset.json" },
  });
  put(join(installed, "frontspan-preset.json"), preset);
  return {
    projectRoot,
    rootFile: join(projectRoot, path),
    expectedRawDigest: digest(source),
    evidence: [
      {
        ...pin,
        packageDirectory: installed,
        expectedDigest: digest(JSON.stringify(preset)),
      },
    ],
  };
}

// Native ESM bindings in both the copied supervisor and Core must see
// the same observers. Match physical identity, not the requested spelling.
async function observe(file, unavailable = false) {
  const target = fs.statSync(file, { bigint: true });
  const bytes = fs.readFileSync(file);
  const text = bytes.toString();
  const events = [];
  function record(path, kind, count) {
    const stat =
      typeof path === "number"
        ? fs.fstatSync(path, { bigint: true })
        : fs.statSync(path, { bigint: true });
    if (stat.dev === target.dev && stat.ino === target.ino)
      events.push([kind, count]);
  }
  const handle = await open(file);
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const { read } = prototype;
  vi.spyOn(prototype, "read").mockImplementation(async function (...args) {
    const result = await read.apply(this, args);
    record(this.fd, "Core", result.bytesRead);
    return result;
  });
  const { readFileSync, readSync } = fs;
  vi.spyOn(fs, "readFileSync").mockImplementation((path, ...args) => {
    const data = readFileSync(path, ...args);
    record(path, "readFileSync", Buffer.byteLength(data));
    return data;
  });
  vi.spyOn(fs, "readSync").mockImplementation((fd, ...args) => {
    const count = readSync(fd, ...args);
    record(fd, "readSync", count);
    return count;
  });
  const { parse } = JSON;
  vi.spyOn(JSON, "parse").mockImplementation((input, ...args) => {
    if (String(input) === text) events.push("parse");
    return parse(input, ...args);
  });
  const { decode } = TextDecoder.prototype;
  vi.spyOn(TextDecoder.prototype, "decode").mockImplementation(function (
    input,
    ...args
  ) {
    if (input && Buffer.from(input).equals(bytes)) events.push("decode");
    return decode.call(this, input, ...args);
  });
  const { spawnSync } = childProcess;
  vi.spyOn(childProcess, "spawnSync").mockImplementation(
    (command, args, options) => {
      const probe =
        command === "/usr/bin/sandbox-exec" &&
        args.includes("--eval") &&
        options.input.length === 0;
      events.push(probe ? "probe" : "worker");
      if (unavailable && probe) return { status: 1, signal: null };
      return spawnSync(command, args, options);
    },
  );
  syncBuiltinESMExports();
  return events;
}

describe.runIf(process.platform === "darwin")(
  "real OAS supervisor input separation",
  () => {
    let root, projectRoot, captureOriginal;
    beforeAll(() => {
      root = fs.realpathSync.native(
        fs.mkdtempSync(join(tmpdir(), "oas-supervisor-")),
      );
      captureOriginal = supervisor(root);
    });
    afterAll(() => {
      if (root) fs.rmSync(root, { recursive: true, force: true });
    });
    beforeEach(() => {
      projectRoot = fs.mkdtempSync(join(root, "project-"));
    });
    afterEach(() => {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      fs.rmSync(projectRoot, { recursive: true, force: true });
    });
    async function refused(request, code) {
      const events = await observe(request.rootFile);
      const result = await captureOriginal(request);
      expect({
        events,
        ok: result.ok,
        codes: result.diagnostics.map((d) => d.code),
      }).toEqual({ events: ["probe"], ok: false, codes: [code] });
    }
    for (const directory of manifests) {
      for (const [kind, pin, code] of [
        ["malformed", "bad", "OAS_RAW_PIN_REQUIRED"],
        ["mismatched", digest("wrong"), "OAS_VALIDATOR_UNAVAILABLE"],
      ]) {
        test(directory + " hard link, " + kind + " pin", async () => {
          const request = project(projectRoot);
          fs.linkSync(join(root, directory, "package.json"), request.rootFile);
          await refused({ ...request, expectedRawDigest: pin }, code);
        });
      }
      test(directory + " hard link, matching pin", async () => {
        const request = project(projectRoot);
        fs.linkSync(join(root, directory, "package.json"), request.rootFile);
        request.expectedRawDigest = digest(fs.readFileSync(request.rootFile));
        await refused(request, "OAS_VALIDATOR_UNAVAILABLE");
      });
      test.each(["missing", "invalid"])(
        directory + " %s manifest",
        async (fault) => {
          const request = project(projectRoot);
          fs.writeFileSync(request.rootFile, source);
          const file = join(root, directory, "package.json");
          fs.renameSync(file, file + ".saved");
          try {
            if (fault === "invalid")
              fs.writeFileSync(file, '{"name":"wrong","version":"1.0.0"}');
            await refused(request, "OAS_VALIDATOR_UNAVAILABLE");
          } finally {
            fs.renameSync(file + ".saved", file);
          }
        },
      );
    }
    test("canonical grant aliases the supervisor's lowercase manifest spelling", async ({
      skip,
    }) => {
      const directory = join(root, "packages/openapi");
      const file = join(directory, "package.json");
      const alias = join(directory, "PACKAGE.json");
      if (!fs.existsSync(alias)) return skip("case-sensitive volume");
      // Keep the grant canonical; it is the supervisor that uses the alternate spelling.
      fs.renameSync(file, alias);
      try {
        const request = project(directory, "installed", "PACKAGE.json");
        expect(fs.realpathSync.native(file)).toBe(request.rootFile);
        await refused(request, "OAS_VALIDATOR_UNAVAILABLE");
      } finally {
        fs.renameSync(alias, file);
      }
    });
    test.each([
      "frontspan.config.json",
      resource,
      endpoint,
      environment,
      "installed/package.json",
      "installed/frontspan-preset.json",
    ])("config or preset alias: %s", async (path) => {
      const request = project(projectRoot);
      if (path === environment) {
        fs.mkdirSync(dirname(join(projectRoot, path)));
        fs.writeFileSync(
          join(projectRoot, path),
          '{"schemaVersion":1,"id":"dev"}',
        );
      }
      fs.linkSync(join(projectRoot, path), request.rootFile);
      await refused(request, "OAS_RESOURCE_INVALID");
    });
    test.for([
      ["installed", "INSTALLED"],
      ["café", "cafe\u0301"],
    ])("equivalent preset spelling %s", async ([stored, alias], { skip }) => {
      const request = project(projectRoot, stored);
      const alternate = join(projectRoot, alias, "package.json");
      if (!fs.existsSync(alternate))
        return skip("volume distinguishes spellings");
      fs.linkSync(alternate, request.rootFile);
      request.evidence[0].packageDirectory = alias;
      await refused(request, "OAS_RESOURCE_INVALID");
    });
    test.each([true, false])(
      "unrelated hard link, matching pin: %s",
      async (matching) => {
        const request = project(projectRoot);
        fs.writeFileSync(request.rootFile, source);
        fs.linkSync(request.rootFile, join(projectRoot, "unrelated"));
        if (!matching) request.expectedRawDigest = digest("wrong");
        const events = await observe(request.rootFile);
        const result = await captureOriginal(request);
        const capture = ["probe", ["readSync", Buffer.byteLength(source)]];
        if (!matching) {
          expect(events).toEqual(capture);
          expect(result.diagnostics.map((d) => d.code)).toEqual([
            "OAS_RAW_PIN_MISMATCH",
          ]);
        } else {
          expect(result).toMatchObject({
            ok: true,
            value: { rawDigest: digest(source) },
          });
          expect(
            events.filter((event) => event !== "decode" && event !== "parse"),
          ).toEqual([...capture, "worker"]);
          expect(events).toContain("decode");
          expect(events).toContain("parse");
          expect(events.at(-1)).toBe("worker");
        }
      },
      20000,
    );
    test("sandbox failure precedes request access", async () => {
      const request = project(projectRoot);
      fs.writeFileSync(request.rootFile, source);
      const events = await observe(request.rootFile, true);
      const result = await captureOriginal(
        new Proxy(request, {
          get() {
            events.push("request");
            throw Error();
          },
        }),
      );
      expect(events).toEqual(["probe"]);
      expect(result.diagnostics.map((d) => d.code)).toEqual([
        "OAS_VALIDATOR_UNAVAILABLE",
      ]);
    });
  },
);
