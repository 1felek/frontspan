import {
  link,
  mkdir,
  readFile,
  rename,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { URL } from "node:url";
import { Buffer } from "node:buffer";
import { expect, it, vi } from "vitest";
import { preflightOwnedTransition } from "../../src/sync/ownership-preflight.js";
import { regeneratePinned } from "../../src/sync/regenerate.js";
import {
  create,
  digest,
  image,
  path,
  recordingPort,
  scenario,
  snapshot,
  text,
  withProject,
} from "./ownership-fixture.mjs";

vi.mock("../../src/sync/regenerate.js", () => ({ regeneratePinned: vi.fn() }));

// Inject synthetic replay results only here. The integration suite uses the
// real reviewed replay path with pinned snapshot bytes and trusted settings.
async function preflight(input, port) {
  regeneratePinned.mockReset();
  for (const { replay, text } of [input.baseline, input.next]) {
    regeneratePinned.mockReturnValueOnce({
      ok: true,
      value: {
        ...replay,
        lockText: text,
        context: { generatedRoot: input.generatedRoot },
      },
    });
  }
  const side = ({ text }) => ({
    lockBytes: Buffer.from(text),
    snapshots: new Map(),
    settings: { generatedRoot: input.generatedRoot },
  });
  return preflightOwnedTransition(
    { baseline: side(input.baseline), next: side(input.next) },
    port,
  );
}

const expectedReads = [
  path.baseline,
  path.shared,
  path.add,
  path.obsolete,
  path.replace,
];
const widgetOwner = [["endpoint", "widgets.read"]];
const sharedOwner = [["schema", "shared"]];
const pin = (value, owners = widgetOwner, kind = "types") => ({
  digest: digest(value),
  kind,
  owners,
});
const row = (path, old, next) => ({ path, old, next });
const lock = ({ baselineText, nextText }) => ({
  oldDigest: digest(baselineText),
  nextDigest: digest(nextText),
});
const rejected = (code) => ({ ok: false, diagnostics: [{ code }] });

async function observe(fixture, mutate, test) {
  await withProject(fixture, async ({ root, control }) => {
    await mutate?.(root, control);
    const before = await snapshot(root);
    const outside = await snapshot(control);
    expect(before.some(([file]) => file === ".cache")).toBe(false);
    const port = recordingPort(root);
    await test(port);
    expect(await snapshot(root)).toEqual(before);
    expect(await snapshot(control)).toEqual(outside);
  });
}

it("records the exact sorted mixed transition, with a separate final baseline", async () => {
  const fixture = scenario();
  await observe(fixture, undefined, async (port) => {
    const outcome = await preflight(fixture.input, port);
    expect(outcome).toEqual({
      ok: true,
      diagnostics: [],
      value: {
        generatedRoot: "src/generated",
        artifacts: [
          row(
            path.shared,
            pin(text.shared, sharedOwner),
            pin(text.shared, sharedOwner),
          ),
          row(path.add, null, pin(text.add)),
          row(path.obsolete, pin(text.obsolete), null),
          row(path.replace, pin(text.old), pin(text.replace)),
        ],
        lock: lock(fixture),
      },
    });
    expect(port.reads).toEqual(expectedReads);
    expect(port.recorded).toEqual([
      {
        transition: outcome.value,
        nextBytes: {
          artifacts: {
            [path.shared]: text.shared,
            [path.add]: text.add,
            [path.replace]: text.replace,
          },
          baseline: fixture.nextText,
        },
      },
    ]);
    expect(Object.isFrozen(outcome.value)).toBe(true);
    expect(Object.isFrozen(outcome.value.artifacts)).toBe(true);
    expect(Object.isFrozen(outcome.value.artifacts[1].next.owners[0])).toBe(
      true,
    );
    expect(Object.isFrozen(outcome.value.lock)).toBe(true);
    expect(Object.isFrozen(port.recorded[0].nextBytes.artifacts)).toBe(true);
  });
});

it.each(["owner-only", "same"])(
  "verifies every path on a %s transition without rewriting bytes",
  async (variant) => {
    const fixture = scenario({ variant });
    await observe(fixture, undefined, async (port) => {
      const outcome = await preflight(fixture.input, port);
      expect(port.reads).toEqual(
        expectedReads.filter((file) => file !== path.add),
      );
      expect(outcome).toEqual({
        ok: true,
        diagnostics: [],
        value: {
          generatedRoot: "src/generated",
          artifacts: [
            row(
              path.shared,
              pin(text.shared, sharedOwner),
              pin(text.shared, variant === "same" ? sharedOwner : widgetOwner),
            ),
            row(path.obsolete, pin(text.obsolete), pin(text.obsolete)),
            row(path.replace, pin(text.old), pin(text.old)),
          ],
          lock: lock(fixture),
        },
      });
      expect(port.recorded).toEqual([
        {
          transition: outcome.value,
          nextBytes: {
            artifacts: {
              [path.shared]: text.shared,
              [path.obsolete]: text.obsolete,
              [path.replace]: text.old,
            },
            baseline: fixture.nextText,
          },
        },
      ]);
    });
  },
);

it.each([
  ["unowned exact output", (root) => create(root, path.add, text.add)],
  [
    "unowned marker",
    (root) =>
      create(root, path.add, "// Generated by Frontspan. Do not edit.\n"),
  ],
  [
    "current equals next, not baseline",
    (root) => writeFile(join(root, path.replace), text.replace),
  ],
  [
    "modified delete",
    (root) => writeFile(join(root, path.obsolete), text.divergent),
  ],
  ["missing replace", (root) => unlink(join(root, path.replace))],
  ["missing delete", (root) => unlink(join(root, path.obsolete))],
  ["missing unchanged", (root) => unlink(join(root, path.shared))],
  [
    "modified unchanged",
    (root) => writeFile(join(root, path.shared), text.divergent),
  ],
  [
    "hard-linked unchanged file",
    (root, outside) =>
      link(join(root, path.shared), join(outside, "shared-hardlink.ts")),
  ],
  [
    "CRLF byte drift",
    (root) =>
      writeFile(join(root, path.replace), text.old.replaceAll("\n", "\r\n")),
  ],
  [
    "dangling symlink at create",
    (root, outside) =>
      symlink(join(outside, "absent.ts"), join(root, path.add)),
  ],
  [
    "symlink at owned path",
    async (root, outside) => {
      await unlink(join(root, path.replace));
      await symlink(join(outside, "sentinel.ts"), join(root, path.replace));
    },
  ],
  [
    "symlink at generated ancestor",
    async (root, outside) => {
      const parent = dirname(join(root, path.add));
      const moved = join(outside, "widgets");
      await rename(parent, moved);
      await symlink(moved, parent);
    },
  ],
  [
    "directory at delete",
    async (root) => {
      await unlink(join(root, path.obsolete));
      await mkdir(join(root, path.obsolete));
      await create(root, path.obsolete + "/sentinel.ts", text.inside);
    },
  ],
  [
    "unowned portable alias",
    (root) => create(root, path.add.replace("new.ts", "NEW.ts"), text.add),
  ],
  [
    "different canonical tracked lock",
    (root) =>
      writeFile(
        join(root, path.baseline),
        scenario({ variant: "owner-only" }).nextText,
      ),
  ],
  ["missing baseline", (root) => unlink(join(root, path.baseline))],
  [
    "symlink at baseline",
    async (root, outside) => {
      await unlink(join(root, path.baseline));
      await symlink(join(outside, "sentinel.ts"), join(root, path.baseline));
    },
  ],
])(
  "rejects %s without recording or changing any entry",
  async (_label, mutate) => {
    const fixture = scenario();
    await observe(fixture, mutate, async (port) => {
      expect(await preflight(fixture.input, port)).toMatchObject(
        rejected("SYNC_TRANSITION_STATE"),
      );
      expect(port.recorded).toEqual([]);
    });
  },
);

it.each(["same", "owner-only"])(
  "rejects missing otherwise unchanged owned files in %s",
  async (variant) => {
    const fixture = scenario({ variant });
    await observe(
      fixture,
      (root) => unlink(join(root, path.shared)),
      async (port) => {
        expect(await preflight(fixture.input, port)).toMatchObject(
          rejected("SYNC_TRANSITION_STATE"),
        );
        expect(port.recorded).toEqual([]);
      },
    );
  },
);

it.each([
  [
    "old lock differs from replay",
    (input) => {
      input.baseline.replay.lockDigest = digest("stale old pin");
    },
  ],
  [
    "next lock differs from replay",
    (input) => {
      input.next.replay.lockDigest = digest("stale next pin");
    },
  ],
  [
    "next lock malformed",
    (input) => {
      input.next.text = "\ufeff" + input.next.text;
      input.next.replay.lockDigest = digest(input.next.text);
    },
  ],
  [
    "next bytes differ",
    (input) => {
      input.next.replay.artifacts[0].content = text.divergent;
    },
  ],
  [
    "next owners differ",
    (input) => {
      input.next.replay.artifacts[0].owners = [["schema", "unknown"]];
    },
  ],
  [
    "next kind differs",
    (input) => {
      input.next.replay.artifacts[0].kind = "barrel";
    },
  ],
  [
    "next file missing",
    (input) => {
      input.next.replay.artifacts.pop();
    },
  ],
  [
    "next file duplicated",
    (input) => {
      input.next.replay.artifacts.push(input.next.replay.artifacts[0]);
    },
  ],
  [
    "next file unpinned",
    (input) => {
      input.next.replay.artifacts.push(image(path.inside, text.inside));
    },
  ],
])("rejects %s before observations", async (_label, tamper) => {
  const { input } = scenario();
  tamper(input);
  const port = { observe: vi.fn(), record: vi.fn() };
  expect(await preflight(input, port)).toMatchObject(
    rejected("SYNC_TRANSITION_EVIDENCE"),
  );
  expect(port.observe).not.toHaveBeenCalled();
  expect(port.record).not.toHaveBeenCalled();
});

it.each([
  [
    "case-folded across locks",
    path.replace,
    path.replace.replace("types.ts", "Types.ts"),
  ],
  ["prefix across locks", path.replace, path.replace + "/nested.ts"],
  ["old path outside root", "src/elsewhere/types.ts", path.add],
  ["next path outside root", path.replace, "src/elsewhere/types.ts"],
])("rejects %s before observations", async (_label, old, newPath) => {
  const fixture = scenario({
    old: [image(old, text.old)],
    next: [image(newPath, text.add)],
  });
  const port = { observe: vi.fn(), record: vi.fn() };
  expect(await preflight(fixture.input, port)).toMatchObject(
    rejected("SYNC_TRANSITION_PATH"),
  );
  expect(port.observe).not.toHaveBeenCalled();
  expect(port.record).not.toHaveBeenCalled();
});

it("fails closed and redacts read failures instead of assuming absence", async () => {
  const fixture = scenario();
  await observe(fixture, undefined, async (port) => {
    const inspect = port.observe;
    port.observe = async (file) => {
      if (file === path.add)
        throw new Error("private editor path /nonpublic/destination");
      return inspect(file);
    };
    const outcome = await preflight(fixture.input, port);
    expect(outcome).toMatchObject(rejected("SYNC_TRANSITION_OBSERVATION"));
    expect(JSON.stringify(outcome)).not.toContain("/nonpublic/destination");
    expect(port.recorded).toEqual([]);
  });
});

it.each(["sync", "async"])("redacts a %s recording failure", async (mode) => {
  const fixture = scenario();
  await observe(fixture, undefined, async (port) => {
    const error = new Error("private recording error");
    port.record =
      mode === "sync"
        ? () => {
            throw error;
          }
        : () => Promise.reject(error);
    const outcome = await preflight(fixture.input, port);
    expect(outcome).toMatchObject(rejected("SYNC_TRANSITION_RECORD"));
    expect(JSON.stringify(outcome)).not.toContain(error.message);
  });
});

it("matches the reviewed #84/#85 union fixture after binding actual filesystem bytes", async () => {
  // Exact no-LF plan bytes from the A-owned issue handoff; not parsed as a
  // production plan or used as authority by the implementation under test.
  const serialized = await readFile(
    new URL("./ownership-known-plan.txt", import.meta.url),
    "utf8",
  );
  expect(digest(serialized)).toBe(
    "sha256:cae9aaad85efc77c131aafef31db9aafc8bf035682139d212eff413c7f45fb71",
  );
  const known = JSON.parse(serialized);
  const contents = [
    ["export {}\n", "export {}\n"],
    [text.shared, text.shared],
    [null, text.add],
    [text.obsolete, null],
    [text.old, text.replace],
  ];
  const old = [];
  const next = [];
  const expectedRows = known.artifacts.map((row, i) => {
    const [oldText, nextText] = contents[i];
    if (row.old)
      old.push(image(row.path, oldText, row.old.owners, row.old.kind));
    if (row.next)
      next.push(image(row.path, nextText, row.next.owners, row.next.kind));
    return {
      path: row.path,
      old: row.old && { ...row.old, digest: digest(oldText) },
      next: row.next && { ...row.next, digest: digest(nextText) },
    };
  });
  const fixture = scenario({ old: old.reverse(), next: next.reverse() });
  await observe(fixture, undefined, async (port) => {
    const result = await preflight(fixture.input, port);
    expect(result).toEqual({
      ok: true,
      diagnostics: [],
      value: {
        generatedRoot: known.generatedRoot,
        artifacts: expectedRows,
        lock: lock(fixture),
      },
    });
    expect(port.reads).toEqual([
      path.baseline,
      ...expectedRows.map(({ path }) => path),
    ]);
    expect(
      result.value.artifacts.map(({ old, next }) =>
        !old
          ? "create"
          : !next
            ? "delete"
            : old.digest === next.digest
              ? "verify"
              : "replace",
      ),
    ).toEqual(["verify", "verify", "create", "delete", "replace"]);
    expect(result.value.artifacts[1].old.owners).not.toEqual(
      result.value.artifacts[1].next.owners,
    );
    expect(port.recorded).toEqual([
      {
        transition: result.value,
        nextBytes: {
          artifacts: Object.fromEntries(
            next.map(({ path, content }) => [path, content]),
          ),
          baseline: fixture.nextText,
        },
      },
    ]);
  });
});
