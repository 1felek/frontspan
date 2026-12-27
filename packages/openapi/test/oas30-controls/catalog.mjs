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
import {
  captureCatalog,
  captureSelection,
} from "../../preflight/oas30/catalog.mjs";

const digest = (text) =>
  "sha256:" + createHash("sha256").update(text).digest("hex");

function encode(document, format) {
  return format === "json"
    ? JSON.stringify(document)
    : Object.entries(document)
        .map(
          ([key, value]) => JSON.stringify(key) + ": " + JSON.stringify(value),
        )
        .join("\n");
}
export function admit(document, format = "json") {
  return admitText(encode(document, format), format);
}
export function selectDocument(document, format, endpoints) {
  return selectText(encode(document, format), format, endpoints);
}
export function selectText(text, format, endpoints, overrides) {
  return configured(text, format, endpoints, (request) =>
    captureSelection({ ...request, ...overrides }),
  );
}
export function admitText(text, format) {
  return configured(
    text,
    format,
    [
      {
        id: "items.list",
        name: "listItems",
        source: { method: "GET", path: "/items" },
      },
    ],
    captureCatalog,
  );
}

async function configured(text, format, endpoints, capture) {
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
    for (const [i, endpoint] of endpoints.entries()) {
      const [domain, key] = endpoint.id.split(".");
      put("frontspan/endpoints/" + domain + "/" + key + "-" + i + ".json", {
        schemaVersion: 1,
        domain,
        resourceId: "items",
        execution: { mode: "types-only" },
        query: { kind: "none" },
        response: { kind: "data" },
        ...endpoint,
      });
    }
    writeFileSync(rootFile, text);
    return await capture({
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
