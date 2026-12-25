// Test composition only. The trusted fixture owns a private directory containing
// one checkout and its external reservation. No checkout-supplied storage path.
import { Buffer } from "node:buffer";
import { constants } from "node:fs";
import {
  mkdir,
  open,
  opendir,
  realpath,
  rmdir,
  unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import process from "node:process";
import {
  check,
  context,
  digest,
  inspect,
  location,
  mode,
  read,
  same,
  syncDir,
  uuid,
} from "../src/config-transaction.mjs";
import { identity, stamp, auth } from "../src/sync-journal.mjs";
import { canonical, exact, row } from "../src/generation-evidence.js";

export const kind = "runtime-transition";
const limit = 4096;
const manual = (value) => check(value, "TX_MANUAL");
export const fingerprint = (s) => `${stamp(s)}:${s.ctimeNs}`;

export function privateDir(s) {
  manual(
    s?.isDirectory() &&
      mode(s) === 0o700 &&
      s.uid === BigInt(process.geteuid()),
  );
}

export async function sandbox(root) {
  const c = await context(root);
  const home = await context(dirname(c.root));
  check(
    basename(c.root) === "checkout" &&
      dirname(home.root) === (await realpath(tmpdir())) &&
      /^frontspan-transition-[a-zA-Z0-9]{6}$/u.test(basename(home.root)),
  );
  privateDir(home.stat);
  privateDir(c.stat);
  return { ...c, home };
}

export async function exclusiveDirectory(parent, name) {
  privateDir(await inspect(parent, dirname(name)));
  try {
    await mkdir(location(parent, name), { mode: 0o700 });
  } catch (error) {
    check(error.code !== "EEXIST", "TX_BUSY");
    throw error;
  }
  const stat = await inspect(parent, name);
  privateDir(stat);
  await syncDir(parent, dirname(name));
  return stat;
}

// Include the identity of the exclusively opened file in its own record before
// syncing. Neither a copied receipt nor an identical replacement is the original.
async function persist(dir, name, make) {
  privateDir(await inspect(dir, "."));
  const file = await open(
    location(dir, name),
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_NOFOLLOW,
    0o600,
  );
  let bytes, s;
  try {
    s = await file.stat({ bigint: true });
    manual(mode(s) === 0o600 && s.nlink === 1n);
    bytes = Buffer.from(canonical(make(identity(s))));
    manual(bytes.length <= limit);
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
  await syncDir(dir, ".");
  const saved = await read(dir, name, limit);
  manual(same(saved.s, s) && saved.bytes.equals(bytes));
  return fingerprint(saved.s);
}

export async function retain(c, build) {
  const created = await exclusiveDirectory(c.home, basename(c.reservation));
  const dir = await context(c.reservation);
  manual(same(created, dir.stat));
  let journal;
  const original = await persist(dir, "receipt", (file) => {
    journal = build([identity(created), file]);
    return journal.receipt;
  });
  const custody = await load(c);
  manual(
    custody.original === original &&
      canonical(custody.r) === canonical(journal.receipt),
  );
  return { ...custody, bytes: journal.bytes };
}

async function member(dir, name) {
  const { s, bytes } = await read(dir, name, limit);
  manual(mode(s) === 0o600);
  const data = exact(bytes.toString("utf8"), false, limit);
  manual(Buffer.from(canonical(data)).equals(bytes));
  return { s, data };
}

export async function load(c) {
  privateDir(await inspect(c.home, "."));
  const directory = await inspect(c.home, basename(c.reservation));
  privateDir(directory);
  const dir = await context(c.reservation);
  manual(same(directory, dir.stat));
  const { s, data } = await member(dir, "receipt");
  const r = row(
    data,
    "kind",
    "version",
    "id",
    "proof",
    "digest",
    "projectBinding",
    "planDigest",
    "custody",
  );
  manual(
    r.kind === kind &&
      r.version === 1 &&
      uuid(r.id) &&
      uuid(r.proof) &&
      digest(r.digest) &&
      digest(r.planDigest) &&
      r.projectBinding === c.binding &&
      canonical(r.custody) === canonical([identity(directory), identity(s)]),
  );
  return { dir, r, original: fingerprint(s) };
}

export async function assertOriginal(c, custody) {
  const current = await load(c);
  manual(
    current.original === custody.original &&
      canonical(current.r) === canonical(custody.r),
  );
}

// Detached anchors bind the inodes of the original and published mutex, not
// just the bytes. A staged decision without its matching publication is manual.
export async function mark(custody, name, value) {
  const { dir, r, original } = custody;
  return persist(dir, name, (file) => ({
    file,
    value,
    tag: auth(r, name, canonical([original, file, value])),
  }));
}
export async function verifyMark(custody, name, value) {
  const { dir, r, original } = custody;
  const { s, data } = await member(dir, name);
  if (value === undefined) value = data.value;
  const file = identity(s);
  manual(
    canonical(data) ===
      canonical({
        file,
        value,
        tag: auth(r, name, canonical([original, file, value])),
      }),
  );
  return fingerprint(s);
}

export async function listing(dir, path, allowed) {
  const names = new Set(allowed);
  const before = await inspect(dir, path);
  privateDir(before);
  for await (const entry of await opendir(location(dir, path)))
    manual(names.delete(entry.name));
  const end = await inspect(dir, path);
  manual(
    !names.size && end && same(before, end) && before.ctimeNs === end.ctimeNs,
  );
}

export async function retire(c, custody, marks) {
  const { dir, original } = custody;
  await listing(dir, ".", [...marks.keys(), "receipt"]);
  for (const [name, expected] of [...marks, ["receipt", original]]) {
    await assertOriginal(c, custody);
    const { s } = await member(dir, name);
    manual(fingerprint(s) === expected);
    await unlink(location(dir, name));
    await syncDir(dir, ".");
  }
  manual(same(dir.stat, await inspect(c.home, basename(c.reservation))));
  await rmdir(c.reservation);
  await syncDir(c.home, ".");
}
