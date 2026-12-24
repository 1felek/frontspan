import { Buffer } from "node:buffer";
import { registerHooks } from "node:module";
import process from "node:process";
import { URL } from "node:url";

import { compileSchema } from "./swagger-draft4.mjs";

/** @typedef {import('../internal/contracts.js').Json} Json */

const limits = Object.freeze({
  documentBytes: 1024 ** 2,
  depth: 64,
  nodes: 100_000,
});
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

  const check = compileSchema();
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
  return check(json);
}

try {
  process.stdout.write((await run()) ? "1\n" : "0\n");
} catch {
  // Never report exceptions, schema details or authored content over IPC.
  process.exitCode = 1;
}
