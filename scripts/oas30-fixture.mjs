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
const digest = (text) =>
  "sha256:" + createHash("sha256").update(text).digest("hex");

export function encode(document, format) {
  return format === "json"
    ? JSON.stringify(document)
    : Object.entries(document)
        .map(
          ([key, value]) => JSON.stringify(key) + ": " + JSON.stringify(value),
        )
        .join("\n");
}
export async function configured(
  text,
  format,
  endpoints,
  capture,
  paths,
  resourceId = "items",
) {
  const projectRoot = realpathSync.native(
    mkdtempSync(join(tmpdir(), "oas30-catalog-")),
  );
  function put(path, value) {
    const file = join(projectRoot, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
  }
  try {
    const path = resourceId + "." + format;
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
      paths,
      presets: [pin],
    });
    put("frontspan/resources/" + resourceId + ".json", {
      schemaVersion: 1,
      id: resourceId,
      kind: "http",
      contract: { kind: "file", path },
    });
    for (const [i, endpoint] of endpoints.entries()) {
      const [domain, key] = endpoint.id.split(".");
      put("frontspan/endpoints/" + domain + "/" + key + "-" + i + ".json", {
        schemaVersion: 1,
        domain,
        resourceId,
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
