import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { captureCatalog } from "../../preflight/oas30/catalog.mjs";

const digest = (text) =>
  "sha256:" + createHash("sha256").update(text).digest("hex");

export function admit(document, format = "json") {
  const text =
    format === "json"
      ? JSON.stringify(document)
      : Object.entries(document)
          .map(
            ([key, value]) =>
              JSON.stringify(key) + ": " + JSON.stringify(value),
          )
          .join("\n");
  return admitText(text, format);
}

export async function admitText(text, format) {
  const projectRoot = realpathSync.native(
    mkdtempSync(join(tmpdir(), "oas30-catalog-")),
  );
  function put(path, value) {
    const file = join(projectRoot, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
  }
  try {
    const path = "items." + format;
    const rootFile = join(projectRoot, path);
    const pin = { package: "@synthetic/offline", version: "1.0.0" };
    const preset = { schemaVersion: 1, defaults: {}, policy: {} };
    put("installed/package.json", {
      name: pin.package,
      version: pin.version,
      exports: { "./frontspan-preset.json": "./frontspan-preset.json" },
    });
    put("installed/frontspan-preset.json", preset);
    put("frontspan.config.json", {
      schemaVersion: 1,
      project: { name: "synthetic" },
      presets: [pin],
    });
    put("frontspan/resources/items.json", {
      schemaVersion: 1,
      id: "items",
      kind: "http",
      contract: { kind: "file", path },
    });
    put("frontspan/endpoints/items/list.json", {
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
    writeFileSync(rootFile, text);
    return await captureCatalog({
      projectRoot,
      rootFile,
      expectedRawDigest: digest(text),
      evidence: [
        {
          ...pin,
          packageDirectory: "installed",
          expectedDigest: digest(JSON.stringify(preset)),
        },
      ],
    });
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
}
