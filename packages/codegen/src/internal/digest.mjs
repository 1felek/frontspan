import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

/** @param {string} text */
export function utf8Length(text) {
  return Buffer.byteLength(text, "utf8");
}

/** @param {string} text */
export function sha256(text) {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}
