import { createHash } from "node:crypto";
import {
  chmod,
  link,
  lstat,
  mkdir,
  readFile,
  rename,
  symlink,
  unlink,
} from "node:fs/promises";
import { dirname } from "node:path";
import { expect, test } from "vitest";
import { canonical } from "../src/generation-evidence.js";
import { fixture } from "./runtime-fixture.mjs";

const hash = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const lock = "frontspan/frontspan.lock.json";
const index = "src/generated/index.ts";
const dir = "src/generated/widgets";
const barrel = `${dir}/index.ts`;
const types = `${dir}/types.ts`;
const schemas = `${dir}/schemas.ts`;
const service = `${dir}/service.ts`;
const store = ".cache/frontspan-transactions";
const json = (value) => canonical(value) + "\n";

const stat = (path) => lstat(path, { bigint: true });
const identity = (s) => `${s.dev}:${s.ino}:${s.birthtimeNs}`;

test("canonical physical bindings, exact lexical union and lock last; no mutation", async (ctx) => {
  const { preview, at, files, candidate, output } = await fixture(ctx);
  const result = await preview();
  expect(result.ok).toBe(true);
  expect(await preview()).toEqual(result);
  const paths = [index, barrel, schemas, service, types, lock];
  const actions = [
    "unchanged",
    "update",
    "create",
    "create",
    "unchanged",
    "update",
  ];
  expect(result.operations).toEqual(
    paths.map((path, i) => ({
      path,
      action: actions[i],
      beforeDigest: files[path] ? hash(files[path]) : null,
      afterDigest: hash(path === lock ? json(candidate) : output[path]),
    })),
  );
  const parentBindings = {},
    targets = {};
  for (const path of paths) {
    parentBindings[path] = hash(identity(await stat(dirname(at(path)))));
    if (files[path]) {
      const s = await stat(at(path));
      targets[path] = {
        identity: hash(`${identity(s)}:${s.mtimeNs}`),
        digest: hash(files[path]),
      };
      expect(await readFile(at(path), "utf8")).toBe(files[path]);
    } else {
      targets[path] = null;
      await expect(stat(at(path))).rejects.toMatchObject({ code: "ENOENT" });
    }
  }
  expect(result.parentBindings).toEqual(parentBindings);
  expect(result.writerStateDigest).toBe(
    hash(
      canonical({
        projectBinding: result.projectBinding,
        parentBindings,
        targets,
        foreignWriterState: "clear",
      }),
    ),
  );
  await expect(stat(at(".cache"))).rejects.toMatchObject({ code: "ENOENT" });
  const copy = await (await fixture(ctx)).preview();
  expect(copy.operations).toEqual(result.operations);
  expect(copy.projectBinding).not.toBe(result.projectBinding);
  expect(copy.writerStateDigest).not.toBe(result.writerStateDigest);
});

test.for([types, barrel, lock])(
  "identical replacement changes binding and a mid-scan swap refuses: %s",
  async (path, ctx) => {
    const { preview, at, put, files } = await fixture(ctx);
    const replace = async () => {
      await put("replacement", files[path]);
      await rename(at("replacement"), at(path));
    };
    const first = await preview();
    await replace();
    const second = await preview();
    expect(second.ok).toBe(true);
    expect(second.writerStateDigest).not.toBe(first.writerStateDigest);
    let calls = 0;
    expect(
      await preview(async (binding) => {
        expect(binding).toBe(first.projectBinding);
        if (++calls === 2) await replace();
        return "clear";
      }),
    ).toEqual({ ok: false, code: "TX_CONFLICT" });
  },
);

test("reparenting the same files changes all affected bindings, including absent creates", async (ctx) => {
  const { preview, at } = await fixture(ctx);
  const first = await preview();
  await rename(at(dir), at("saved"));
  await mkdir(at(dir));
  for (const file of [types, barrel])
    await rename(at(`saved/${file.split("/").at(-1)}`), at(file));
  const second = await preview();
  expect(second.ok).toBe(true);
  for (const path of [types, barrel, service, schemas])
    expect(second.parentBindings[path]).not.toBe(first.parentBindings[path]);
  expect(second.writerStateDigest).not.toBe(first.writerStateDigest);
});

test.for([
  ["missing owned", ({ at }) => unlink(at(types))],
  ["edited barrel", ({ put }) => put(barrel, "changed")],
  ["changed lock", ({ put }) => put(lock, "private")],
  ["missing lock", ({ at }) => unlink(at(lock))],
  ["occupied service", ({ put, output }) => put(service, output[service])],
  ["occupied schemas", ({ put }) => put(schemas, "")],
  ["alias", ({ put }) => put(`${dir}/Service.ts`, "private")],
  ["extra nested", ({ put }) => put(`${dir}/nested/manual.ts`, "private")],
  ["hardlink", ({ at }) => link(at(index), at("outside"))],
  ["executable", ({ at }) => chmod(at(lock), 0o755)],
  ["dangling link", ({ at }) => symlink("missing", at(service))],
  [
    "linked parent",
    async ({ at }) => {
      await rename(at(dir), at("saved"));
      await symlink(at("saved"), at(dir));
    },
  ],
])("refuses %s", async ([, change], ctx) => {
  const f = await fixture(ctx);
  await change(f);
  expect(await f.preview()).toEqual({ ok: false, code: "TX_CONFLICT" });
});

test.for([
  ["delete", ({ candidate }) => delete candidate.artifacts[index]],
  [
    "extra baseline",
    ({ baseline }) => (baseline.artifacts[service] = baseline.artifacts[index]),
  ],
  [
    "wrong role",
    ({ candidate }) => (candidate.artifacts[schemas].kind = "types"),
  ],
  [
    "foreign owner",
    ({ candidate }) =>
      (candidate.artifacts[service].owners = [["domain", "widgets"]]),
  ],
  ["unowned model", ({ baseline }) => baseline.artifacts[types].owners.pop()],
  ["toolchain", ({ candidate }) => (candidate.toolchain.parser = "1.5.1")],
  [
    "source drift",
    ({ candidate }) =>
      (candidate.resources.widgets.sourceDigest = hash("other")),
  ],
  [
    "unsafe path",
    ({ candidate }) =>
      (candidate.artifacts["../other"] = candidate.artifacts[index]),
  ],
  ["extra output", ({ output }) => (output["other.ts"] = "extra\n")],
  ["digest mismatch", ({ output }) => (output[schemas] = "changed\n")],
  [
    "types drift",
    ({ candidate, output }) => {
      output[types] = "other\n";
      candidate.artifacts[types].digest = hash(output[types]);
    },
  ],
])("invalid replay: %s", async ([, change], ctx) => {
  const f = await fixture(ctx);
  change(f);
  expect(await f.preview()).toEqual({ ok: false, code: "TX_INVALID" });
});

test.for([
  "project.lock",
  "pending.sync",
  "pending.recover",
  "pending.stage",
  "pending.first-generation",
  "pending.claim",
])("foreign state %s", async (name, ctx) => {
  const { put, preview } = await fixture(ctx);
  await put(`${store}/${name}`, "private");
  expect(await preview()).toEqual({
    ok: false,
    code:
      name === "project.lock" || name === "pending.recover"
        ? "TX_BUSY"
        : "TX_MANUAL",
  });
});

test("brackets observations with custody and mutex checks", async (ctx) => {
  const { preview, put } = await fixture(ctx);
  expect(await preview(async () => "unknown")).toEqual({
    ok: false,
    code: "TX_BUSY",
  });
  let calls = 0;
  expect(await preview(async () => (++calls === 1 ? "clear" : "busy"))).toEqual(
    { ok: false, code: "TX_BUSY" },
  );
  expect(
    await preview(async () => {
      await put(`${store}/.gitignore`, "*\n");
      return "clear";
    }),
  ).toEqual({ ok: false, code: "TX_CONFLICT" });
  expect((await preview()).ok).toBe(true);
});
