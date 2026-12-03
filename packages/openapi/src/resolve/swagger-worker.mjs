import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import process from "node:process";
import { pathToFileURL, URL } from "node:url";

/** @typedef {import('../internal/contracts.js').Json} Json */

const limits = Object.freeze({
  documentBytes: 1024 ** 2,
  depth: 64,
  nodes: 100_000,
});
const schemaUrl = "http://swagger.io/v2/schema.json";
const schemaHash =
  "b36871c8016292c5e66dd3b203e69aeff98bfef97e0b3c67c1909036095586a5";
const schemaSize = 40_247;

function loadSchema() {
  const file = openSync(
    new URL("./swagger-2.0.schema.json", import.meta.url),
    "r",
  );
  const bytes = Buffer.allocUnsafe(schemaSize + 1);
  let size = 0;
  try {
    while (size < bytes.length) {
      const count = readSync(file, bytes, size, bytes.length - size, null);
      if (count === 0) break;
      size += count;
    }
  } finally {
    closeSync(file);
  }
  const artifact = bytes.subarray(0, size);
  if (
    size !== schemaSize ||
    createHash("sha256").update(artifact).digest("hex") !== schemaHash
  ) {
    throw new Error("Unexpected Swagger schema artifact.");
  }
  return JSON.parse(artifact.toString("utf8"));
}

async function compileSchema() {
  const Browser = await import("@hyperjump/browser");
  const Draft04 = await import("@hyperjump/json-schema/draft-04");
  await import("@hyperjump/json-schema/formats");
  const require = createRequire(import.meta.url);
  const fromDraft04 = createRequire(
    require.resolve("@hyperjump/json-schema/draft-04"),
  );
  const peer = pathToFileURL(fromDraft04.resolve("@hyperjump/browser")).href;
  if (
    peer !== import.meta.resolve("@hyperjump/browser") ||
    (await import(peer)) !== Browser
  ) {
    throw new Error("Unexpected Swagger validator peer instance.");
  }
  for (const [scheme, url] of [
    ["http", "http://example.invalid/frontspan-schema-probe"],
    ["https", "https://example.invalid/frontspan-schema-probe"],
    ["file", "file:///nonexistent/frontspan-schema-probe"],
  ]) {
    Browser.removeUriSchemePlugin(scheme);
    try {
      await Browser.get(url);
      throw new Error("Unexpected Swagger schema retrieval.");
    } catch (error) {
      if (
        !(error?.cause instanceof Browser.UnsupportedUriSchemeError) ||
        error.cause.scheme !== scheme
      ) {
        throw error;
      }
    }
  }
  Draft04.setMetaSchemaOutputFormat(Draft04.FLAG);
  Draft04.setShouldValidateSchema(true);
  Draft04.setShouldValidateFormat(true);
  if (
    !Draft04.getShouldValidateSchema() ||
    !Draft04.getShouldValidateFormat()
  ) {
    throw new Error("Swagger schema assertions are unavailable.");
  }
  Draft04.registerSchema(loadSchema(), schemaUrl);
  const check = await Draft04.validate(schemaUrl);
  /** @param {Json} document */
  return (document) => check(document, Draft04.FLAG);
}

async function loadDecoder() {
  // Resolve the existing public subpath as a package self-reference, so the
  // Node allowlist doesn't have to grant the entire symlinked core workspace.
  const decoderUrl = new URL("./decode.mjs", import.meta.url).href;
  const coreManifest = new URL("../../../core/package.json", import.meta.url)
    .href;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      return next(
        specifier,
        specifier === "@frontspan/core/strict-json" &&
          context.parentURL === decoderUrl
          ? { ...context, parentURL: coreManifest }
          : context,
      );
    },
  });
  try {
    return await import("./decode.mjs");
  } finally {
    hook.deregister();
  }
}

async function readFrame() {
  const frame = Buffer.allocUnsafe(4 + limits.documentBytes);
  let size = 0;
  for await (const chunk of process.stdin) {
    if (chunk.length > frame.length - size)
      throw new Error("Invalid Swagger frame.");
    frame.set(chunk, size);
    size += chunk.length;
  }
  if (size < 4 || frame.readUInt32BE(0) !== size - 4) {
    throw new Error("Invalid Swagger frame.");
  }
  return frame.subarray(4, size);
}

/** @param {Json} value */
function freeze(value) {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
}

async function run() {
  const format = process.argv[2];
  if (process.argv.length !== 3 || (format !== "json" && format !== "yaml")) {
    throw new Error("Invalid Swagger worker arguments.");
  }
  const denied = ["fs.write", "child", "worker", "addons", "wasi"];
  if (Number(process.versions.node.split(".")[0]) >= 26) denied.push("net");
  if (
    !process.permission ||
    denied.some((scope) => process.permission.has(scope))
  ) {
    throw new Error("Swagger worker permissions are unavailable.");
  }

  const check = await compileSchema();
  const { decodeDocument, DecodeError } = await loadDecoder();
  const bytes = await readFrame();
  let json;
  try {
    ({ json } = decodeDocument(bytes, format, limits));
  } catch (error) {
    if (error instanceof DecodeError) return false;
    throw error;
  }
  if (
    json === null ||
    typeof json !== "object" ||
    Array.isArray(json) ||
    !Object.hasOwn(json, "swagger") ||
    json.swagger !== "2.0" ||
    Object.hasOwn(json, "openapi")
  ) {
    return false;
  }
  freeze(json);
  const verdict = check(json);
  if (
    typeof verdict?.valid !== "boolean" ||
    !Object.hasOwn(verdict, "valid") ||
    Object.keys(verdict).length !== 1
  ) {
    throw new Error("Invalid Swagger validator verdict.");
  }
  return verdict.valid;
}

try {
  process.stdout.write((await run()) ? "1\n" : "0\n");
} catch {
  // Never report exceptions, schema details or authored content over IPC.
  process.exitCode = 1;
}
