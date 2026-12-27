import { Buffer } from "node:buffer";
import { registerHooks } from "node:module";
import process from "node:process";
import { URL } from "node:url";

import { compileSchema } from "./adapter.mjs";
import { validForms } from "./forms.mjs";

const documentBytes = 1024 ** 2;
async function loadDecoder() {
  // Resolve the existing public subpath as a package self-reference, so the
  // Node allowlist doesn't have to grant the entire symlinked core workspace.
  const decoderUrl = new URL("../../src/resolve/decode.mjs", import.meta.url)
    .href;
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
  const frame = Buffer.allocUnsafe(4 + documentBytes);
  let size = 0;
  for await (const chunk of process.stdin) {
    if (chunk.length > frame.length - size)
      throw new Error("Invalid OAS 3.0 frame.");
    frame.set(chunk, size);
    size += chunk.length;
  }
  if (size < 4 || frame.readUInt32BE(0) !== size - 4) {
    throw new Error("Invalid OAS 3.0 frame.");
  }
  return frame.subarray(4, size);
}

async function run() {
  const format = process.argv[2];
  if (process.argv.length !== 3 || (format !== "json" && format !== "yaml")) {
    throw new Error("Invalid OAS 3.0 worker arguments.");
  }
  const denied = ["fs.write", "child", "worker", "addons", "wasi"];
  if (Number(process.versions.node.split(".")[0]) >= 26) denied.push("net");
  if (
    !process.permission ||
    denied.some((scope) => process.permission.has(scope))
  ) {
    throw new Error("OAS 3.0 worker permissions are unavailable.");
  }

  const check = compileSchema();
  const { decodeOriginal } = await loadDecoder();
  if (typeof decodeOriginal !== "function") throw Error("Missing decoder.");
  const bytes = await readFrame();
  let json;
  try {
    json = decodeOriginal(bytes, format);
  } catch {
    return false;
  }
  return check(json) && validForms(json) === true;
}

try {
  process.stdout.write((await run()) ? "1\n" : "0\n");
} catch {
  // Never report exceptions, schema details or authored content over IPC.
  process.exitCode = 1;
}
