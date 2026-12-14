import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { URL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const fixtures = new URL("./fixtures/studio-parity/", import.meta.url);

async function snapshot(root, relative = "") {
  const file = join(root, relative);
  const stat = await lstat(file, { bigint: true });
  const info = [
    relative,
    stat.dev,
    stat.ino,
    stat.mode,
    stat.mtimeNs,
    stat.ctimeNs,
    stat.nlink,
  ];
  if (stat.isFile()) return [[...info, await readFile(file)]];
  assert(stat.isDirectory(), `unexpected project entry: ${relative}`);
  const entries = [info];
  for (const name of (await readdir(file)).sort())
    entries.push(...(await snapshot(root, join(relative, name))));
  return entries;
}

/**
 * Positive Sync in an already-installed packed consumer, not via the CLI bin.
 * `project` is a fresh disposable path owned by the caller; it is left in
 * place for the caller's cleanup. `adapter` is the compiled workspace file.
 */
export async function smokeStudioParity({ consumer, project, adapter }) {
  assert.equal(
    typeof process.geteuid,
    "function",
    "positive Sync requires POSIX observation",
  );
  const cwd = await realpath(consumer);
  const requested = resolve(project);
  const fixturePath = new URL("breaking.json", fixtures);
  const { files } = JSON.parse(await readFile(fixturePath, "utf8"));
  await mkdir(requested);
  const root = await realpath(requested);
  for (const [path, bytes] of Object.entries(files)) {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes, { flag: "wx", mode: 0o640 });
  }

  const dir = await mkdtemp(join(cwd, ".studio-parity-"));
  try {
    await copyFile(adapter, join(dir, "studio-service.mjs"));
    await copyFile(fixturePath, join(dir, "breaking.json"));
    const child = join(dir, "run.mjs");
    await copyFile(new URL("run.mjs", fixtures), child);
    const before = await snapshot(root);
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    delete env.NODE_PATH;
    delete env.NODE_USE_ENV_PROXY;
    const permissions = ["--permission", "--allow-fs-read=*"];
    // Node 26 gates even the loopback listener; Node 24 has no network flag.
    // The child separately limits outbound TCP to the parity server.
    if (process.allowedNodeEnvironmentFlags.has("--allow-net"))
      permissions.push("--allow-net");
    try {
      // The harness may seed files, but neither tested read path needs write,
      // subprocess, worker, or native addon permissions in the child.
      await run(process.execPath, [...permissions, child, cwd, root], {
        cwd,
        env,
        timeout: 60_000,
        killSignal: "SIGKILL",
        maxBuffer: 64 * 1024,
      });
    } finally {
      assert.deepEqual(
        await snapshot(root),
        before,
        "packed parity changed the project tree",
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
