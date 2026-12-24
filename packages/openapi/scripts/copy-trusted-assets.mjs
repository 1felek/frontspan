import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { URL } from "node:url";

const packageRoot = new URL("../", import.meta.url);
const files = [
  [
    "src/resolve/draft-04.schema.json",
    "resolve/draft-04.schema.json",
    4357,
    "e1489d0b4755f02793302591d3fcb8f07b6893a82a94f24895f8e4edf11b82e2",
  ],
  [
    "src/resolve/swagger-2.0.schema.json",
    "resolve/swagger-2.0.schema.json",
    40247,
    "b36871c8016292c5e66dd3b203e69aeff98bfef97e0b3c67c1909036095586a5",
  ],
  [
    "licenses/LICENSE.draft-04.BSD-3-Clause.txt",
    "licenses/LICENSE.draft-04.BSD-3-Clause.txt",
    1482,
    "d57ac1ad2022def8ddbf253b57452abf7a713465e494443cf52cc1bbd721b323",
  ],
  [
    "licenses/LICENSE.jsonschema.MIT.txt",
    "licenses/LICENSE.jsonschema.MIT.txt",
    1121,
    "d8677215c6a06c7e47ddfb1aa10002b5f4ddb9116736b762864d014be6ee971e",
  ],
  [
    "NOTICE",
    "NOTICE",
    906,
    "c91e52a732917b334d6adb3e791a3be046b7a6415aa5a68e5206a5bbbd0edd26",
  ],
  [
    "../../LICENSE",
    "LICENSE",
    11357,
    "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4",
  ],
];

const verified = files.map(([source, target, length, sha256]) => {
  const data = readFileSync(new URL(source, packageRoot));
  if (
    data.length !== length ||
    createHash("sha256").update(data).digest("hex") !== sha256
  ) {
    throw new Error(`Unexpected build asset: ${source}`);
  }
  return [new URL(`dist/${target}`, packageRoot), data];
});

for (const [target, data] of verified) {
  mkdirSync(new URL("./", target), { recursive: true });
  writeFileSync(target, data);
}
