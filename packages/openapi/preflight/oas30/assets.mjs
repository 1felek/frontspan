import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";

// Source URL, private build name, exact length and SHA-256. Never resolve
// these from document data or retrieve a schema by its declared ID.
export const assets = [
  [
    "assets/oas30.schema",
    "oas30.schema",
    35752,
    "7a0db7311a69d8b7f2505f59c5d4cbb58539a0961df0c05724a07538014822cf",
  ],
  [
    "assets/LICENSE",
    "LICENSE",
    11345,
    "4948367c65e1ce06690e2cadc6e86fce1a6a6db55ef874ce4b78c0f472ce5f13",
  ],
  [
    "assets/NOTICE",
    "NOTICE",
    685,
    "da82bb171bb69a993b33477a3fdb72300238b65d8a37f4a014c05ab201c0798a",
  ],
  [
    "../../src/resolve/draft-04.schema.json",
    "draft-04.schema.json",
    4357,
    "e1489d0b4755f02793302591d3fcb8f07b6893a82a94f24895f8e4edf11b82e2",
  ],
].map(([source, name, size, hash]) =>
  Object.freeze({
    path: fileURLToPath(new URL(source, import.meta.url)),
    name,
    size,
    hash,
  }),
);
Object.freeze(assets);

export function verifiedBytes({ path, size, hash }) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== size)
      throw Error("Unexpected asset size.");
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) break;
      offset += n;
    }
    const data = bytes.subarray(0, offset);
    if (
      offset !== size ||
      createHash("sha256").update(data).digest("hex") !== hash
    )
      throw Error("Unexpected asset digest.");
    return data;
  } finally {
    closeSync(fd);
  }
}

export function loadSchemas() {
  const bytes = Object.fromEntries(
    assets.map((asset) => [asset.name, verifiedBytes(asset)]),
  );
  return {
    schema: JSON.parse(bytes["oas30.schema"].toString("utf8")),
    meta: JSON.parse(bytes["draft-04.schema.json"].toString("utf8")),
  };
}
