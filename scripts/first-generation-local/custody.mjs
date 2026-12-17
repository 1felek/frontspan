import { Buffer } from "node:buffer";

import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import process from "node:process";
import { byteDigest } from "./codegen/sync/snapshot-bytes.mjs";
import { retainReceipt } from "./receipt.mjs";

const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
const owned = (s, mode) =>
  s.uid === process.geteuid() && (s.mode & 0o7777) === mode;
const absent = (error) => error?.code === "ENOENT";
const maxBytes = 4096;
const invalid = () => new Error("Invalid local recovery custody");

// A fixed, exclusive slot per physical checkout. The claim is written under
// Core's lock, never reused, and removed before the slot can be freed.
export async function recoverySlot(root, create) {
  const home = homedir();
  const location = join(home, ".frontspan-first-generation-v1");
  const outside = relative(root, location);
  if (!outside.startsWith(`..${sep}`) || (await realpath(home)) !== home)
    throw invalid();
  const homeStat = await lstat(home);
  if (
    !homeStat.isDirectory() ||
    homeStat.uid !== process.geteuid() ||
    homeStat.mode & 0o022
  )
    throw invalid();
  if (create) {
    try {
      await mkdir(location, { mode: 0o700 });
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }
  const directory = await lstat(location);
  if (!directory.isDirectory() || !owned(directory, 0o700)) throw invalid();
  const key = byteDigest(Buffer.from(root)).slice(7);
  const file = join(location, `${key}.receipt`);
  const claim = join(location, `${key}.claim`);
  async function checkDirectory() {
    const live = await lstat(location);
    if (
      !same(directory, live) ||
      !owned(live, 0o700) ||
      (await realpath(location)) !== location
    )
      throw invalid();
  }
  async function read(path) {
    await checkDirectory();
    let handle;
    try {
      handle = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      if (absent(error)) return null;
      throw error;
    }
    try {
      const info = await handle.stat();
      if (
        !info.isFile() ||
        !owned(info, 0o600) ||
        info.nlink !== 1 ||
        info.size > maxBytes
      )
        throw invalid();
      const buffer = Buffer.alloc(maxBytes + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const after = await lstat(path);
      if (
        !same(info, after) ||
        info.ctimeMs !== after.ctimeMs ||
        bytesRead !== info.size
      )
        throw invalid();
      await checkDirectory();
      return JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
    } finally {
      await handle.close();
    }
  }
  const match = (a, b) => a !== null && JSON.stringify(a) === JSON.stringify(b);
  return {
    read: () => read(file),
    async retain(record) {
      await checkDirectory();
      if (
        (await read(claim)) !== null ||
        Buffer.byteLength(JSON.stringify(record)) + 1 > maxBytes
      )
        throw invalid();
      await retainReceipt(root, location, file, record);
    },
    async claim(record) {
      if (!match(await read(file), record)) throw invalid();
      await retainReceipt(root, location, claim, { id: record.receipt.id });
    },
    async release(record) {
      if (!match(await read(file), record)) throw invalid();
      const marker = await read(claim);
      if (marker !== null) {
        if (!match(marker, { id: record.receipt.id })) throw invalid();
        await unlink(claim);
      }
      await unlink(file);
      const parent = await open(
        location,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        await checkDirectory();
        if (!same(directory, await parent.stat())) throw invalid();
        await parent.sync();
      } finally {
        await parent.close();
      }
    },
  };
}
