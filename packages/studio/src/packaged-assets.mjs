import { lstat, open } from "node:fs/promises";
import { Buffer } from "node:buffer";
import { URL } from "node:url";
import { TextDecoder } from "node:util";

const assetPath =
  /^assets\/[A-Za-z0-9_-]+-[A-Za-z0-9_-]{8,64}\.(?:js|css|svg|png|woff2)(?![\s\S])/;
const types = {
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  svg: "image/svg+xml; charset=utf-8",
  png: "image/png",
  woff2: "font/woff2",
};

function validateTextAsset(bytes) {
  // Match what the client receives; embedded maps can expose sources without another request.
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\0")) throw new Error();
  } catch {
    throw new Error("Invalid Studio text asset encoding");
  }
  if (/(?:\/\/|\/\*)\s*[#@]\s*sourceMappingURL\s*=/.test(text)) {
    throw new Error("Source maps are not permitted in Studio assets");
  }
}

async function read(url, limit) {
  if (!(await lstat(url)).isFile())
    throw new Error("Invalid Studio asset file");
  const file = await open(url, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit)
      throw new Error("Invalid Studio asset size");
    const bytes = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const { bytesRead } = await file.read(
        bytes,
        used,
        bytes.length - used,
        used,
      );
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used !== stat.size) throw new Error("Studio asset changed during load");
    return bytes.subarray(0, used);
  } finally {
    await file.close();
  }
}

export async function loadAssets(
  directory = new URL("./static/", import.meta.url),
) {
  // Only the immutable package build controls this directory and manifest, never an HTTP request.
  if (!(await lstat(directory)).isDirectory())
    throw new Error("Invalid Studio asset directory");
  const paths = JSON.parse(
    (await read(new URL("manifest.json", directory), 8192)).toString("utf8"),
  );
  if (
    !Array.isArray(paths) ||
    paths.length > 32 ||
    paths.some((path) => typeof path !== "string" || !assetPath.test(path))
  ) {
    throw new Error("Invalid Studio asset manifest");
  }
  if (
    paths.length &&
    !(await lstat(new URL("assets", directory))).isDirectory()
  )
    throw new Error("Invalid Studio asset directory");
  const index = await read(new URL("index.html", directory), 64 * 1024);
  validateTextAsset(index);
  const assets = new Map([
    ["/", { bytes: index, type: "text/html; charset=utf-8" }],
  ]);
  let remaining = 8 * 1024 * 1024 - index.byteLength;
  for (const path of paths) {
    if (assets.has(`/${path}`)) throw new Error("Duplicate Studio asset");
    const bytes = await read(
      new URL(path, directory),
      Math.min(2 * 1024 * 1024, remaining),
    );
    remaining -= bytes.byteLength;
    const extension = path.split(".").at(-1);
    if (extension === "js" || extension === "css" || extension === "svg")
      validateTextAsset(bytes);
    assets.set(`/${path}`, { bytes, type: types[extension] });
  }
  return assets;
}
