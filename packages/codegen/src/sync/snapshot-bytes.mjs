import { createHash } from "node:crypto";
import { TextDecoder, TextEncoder } from "node:util";

/** @param {Uint8Array} bytes */
export function byteDigest(bytes) {
  return "sha256:" + createHash("sha256").update(bytes).digest("hex");
}

/** @param {Uint8Array} bytes */
export function snapshotUtf8(bytes) {
  // Preserve a BOM so canonical comparison rejects it. Never repair invalid UTF-8.
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    bytes,
  );
}

/** @param {string} text */
export function utf8Bytes(text) {
  return new TextEncoder().encode(text);
}
