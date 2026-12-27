// Private asset-only build: node packages/openapi/scripts/build-oas30.mjs
// No emitted package changes. Existing output must already be an exact copy.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { assets, verifiedBytes } from "../preflight/oas30/assets.mjs";
import { compileSchema } from "../preflight/oas30/adapter.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const cache = join(root, ".cache");
const output = join(cache, "oas30-assets");
const inventory = [
  ...assets,
  {
    path: join(root, "licenses/LICENSE.draft-04.BSD-3-Clause.txt"),
    name: "LICENSE.draft-04.BSD-3-Clause.txt",
    size: 1482,
    hash: "d57ac1ad2022def8ddbf253b57452abf7a713465e494443cf52cc1bbd721b323",
  },
  {
    path: join(root, "licenses/LICENSE.jsonschema.MIT.txt"),
    name: "LICENSE.jsonschema.MIT.txt",
    size: 1121,
    hash: "d8677215c6a06c7e47ddfb1aa10002b5f4ddb9116736b762864d014be6ee971e",
  },
  {
    path: join(root, "NOTICE"),
    name: "NOTICE.openapi",
    size: 906,
    hash: "c91e52a732917b334d6adb3e791a3be046b7a6415aa5a68e5206a5bbbd0edd26",
  },
];
const copies = inventory.map((asset) => {
  assert.equal(realpathSync(asset.path), asset.path);
  return {
    ...asset,
    path: join(output, asset.name),
    data: verifiedBytes(asset),
  };
});
compileSchema(); // Trusted meta-validation only; never process authored input here.
if (!existsSync(cache)) mkdirSync(cache);
assert.equal(realpathSync(cache), cache);
if (!existsSync(output)) {
  mkdirSync(output);
  for (const { path, data } of copies)
    writeFileSync(path, data, { flag: "wx" });
}
assert.equal(realpathSync(output), output);
assert.deepEqual(readdirSync(output).sort(), copies.map((c) => c.name).sort());
for (const copy of copies) assert(verifiedBytes(copy).equals(copy.data));
