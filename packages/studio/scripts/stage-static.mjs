import { mkdir, rm, writeFile } from "node:fs/promises";
import { URL } from "node:url";
import { loadAssets } from "../src/packaged-assets.mjs";

const files = await loadAssets(new URL("../static/", import.meta.url));
const destination = new URL("../dist/static/", import.meta.url);
await rm(destination, { recursive: true, force: true });
await mkdir(destination, { recursive: true });
const paths = [];
for (const [key, { bytes }] of files) {
  const path = key === "/" ? "index.html" : key.slice(1);
  if (key !== "/") {
    await mkdir(new URL("assets/", destination), { recursive: true });
    paths.push(path);
  }
  await writeFile(new URL(path, destination), bytes, { flag: "wx" });
}
await writeFile(
  new URL("manifest.json", destination),
  JSON.stringify(paths) + "\n",
  { flag: "wx" },
);
