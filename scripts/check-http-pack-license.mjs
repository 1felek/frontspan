import assert from "node:assert/strict";
import { log } from "node:console";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";

const http = fileURLToPath(new URL("../packages/http/", import.meta.url));
const license = readFileSync(new URL("../LICENSE", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "frontspan-http-pack-"));

try {
  for (const [manager, flags] of [
    [
      "npm",
      ["--offline", "--ignore-scripts", "--cache", join(scratch, "cache")],
    ],
    ["pnpm", ["--config.ignore-scripts=true"]],
  ]) {
    const destination = join(scratch, manager);
    mkdirSync(destination);
    execFileSync(
      manager,
      ["pack", ...flags, "--pack-destination", destination],
      { cwd: http, stdio: ["ignore", "ignore", "inherit"] },
    );
    const archive = join(destination, "frontspan-http-0.0.0.tgz");
    const members = execFileSync("tar", ["-tf", archive], { encoding: "utf8" })
      .trimEnd()
      .split("\n");
    assert.equal(
      members.filter((member) => member === "package/LICENSE").length,
      1,
      `${manager} archive must contain exactly one package/LICENSE`,
    );
    assert.deepEqual(
      execFileSync("tar", ["-xOf", archive, "package/LICENSE"]),
      license,
      `${manager} archive LICENSE differs from repository LICENSE`,
    );
    log(`${manager} archive LICENSE matches repository LICENSE`);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
