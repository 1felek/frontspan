import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const path = {
  baseline: "frontspan/frontspan.lock.json",
  add: "src/generated/widgets/new.ts",
  obsolete: "src/generated/widgets/obsolete.ts",
  replace: "src/generated/widgets/types.ts",
  shared: "src/generated/shared/types.ts",
  inside: "src/generated/widgets/notes.ts",
  outside: "src/features/widgets/custom.ts",
};
export const text = {
  add: "export type NewWidget = { id: string };\n",
  obsolete: "export type Obsolete = never;\n",
  old: "export type Widget = { id: string };\n",
  replace: "export type Widget = { id: string; title?: string };\n",
  shared: "export type Shared = { code: string };\n",
  inside: "// handwritten note under generated root\n",
  outside: "// handwritten adapter outside generated root\n",
  divergent: "// concurrent editor write — preserve these bytes\n",
};
export const digest = (bytes) =>
  "sha256:" + createHash("sha256").update(bytes).digest("hex");
const owner = [["endpoint", "widgets.read"]];
const sharedOwner = [["schema", "shared"]];
const metadata = (content, owners, kind = "types") => ({
  digest: digest(content),
  kind,
  owners,
});
export const image = (file, content, owners = owner, kind) => ({
  path: file,
  content,
  dependencies: [],
  ...metadata(content, owners, kind),
});

// Independently ordered lock v1 text, with synthetic snapshot digests for the
// seam tests. The separately tested replay integration supplies real snapshot bytes.
function lock(artifacts, version) {
  return (
    JSON.stringify({
      artifacts: Object.fromEntries(
        Object.keys(artifacts)
          .sort()
          .map((file) => [file, artifacts[file]]),
      ),
      configSchemaVersion: 1,
      endpoints: {
        "widgets.read": {
          exposedDigest: digest(version + ":exposed"),
          sourceOperationId: '["widgets","GET","/widgets"]',
        },
      },
      generationInputDigest: digest(version + ":generation"),
      irVersion: 1,
      lockVersion: 1,
      policyDigest: digest("fixture:policy"),
      resources: {
        widgets: {
          rawDigest: digest(version + ":raw"),
          snapshotDigest: digest(version + ":snapshot"),
          sourceDigest: digest(version + ":source"),
          sourceVersion: "2.0",
        },
      },
      toolchain: {
        emitter: "0.0.0",
        formatter: "3.10.1",
        frontspan: "0.0.0",
        parser: "1.18.1",
      },
    }) + "\n"
  );
}

export function scenario({ variant = "mixed", old, next } = {}) {
  old ??= [
    image(path.obsolete, text.obsolete),
    image(path.replace, text.old),
    image(path.shared, text.shared, sharedOwner),
  ];
  next ??=
    variant === "mixed"
      ? [
          image(path.replace, text.replace),
          image(path.shared, text.shared, sharedOwner),
          image(path.add, text.add),
        ]
      : old.map((artifact) =>
          variant === "owner-only" && artifact.path === path.shared
            ? image(path.shared, text.shared)
            : artifact,
        );
  const pins = (artifacts) =>
    Object.fromEntries(
      artifacts.map(({ path: file, content, owners, kind }) => [
        file,
        metadata(content, owners, kind),
      ]),
    );
  const baselineText = lock(pins(old), "before");
  const nextText =
    variant === "same"
      ? baselineText
      : lock(pins(next), variant === "owner-only" ? "before" : "after");
  return {
    baselineText,
    nextText,
    old,
    input: {
      generatedRoot: "src/generated",
      baseline: {
        text: baselineText,
        replay: { lockDigest: digest(baselineText) },
      },
      next: {
        text: nextText,
        replay: { lockDigest: digest(nextText), artifacts: next },
      },
    },
  };
}

export async function create(root, file, content) {
  const absolute = join(root, file);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, content, { flag: "wx", mode: 0o640 });
}

export async function withProject(scenario, run) {
  const sandbox = await mkdtemp(
    join(await realpath(tmpdir()), "frontspan-s4-ownership-"),
  );
  try {
    const root = join(sandbox, "project");
    const control = join(sandbox, "referents");
    await create(root, path.baseline, scenario.baselineText);
    await create(root, path.inside, text.inside);
    await create(root, path.outside, text.outside);
    await create(control, "sentinel.ts", text.outside);
    for (const artifact of scenario.old)
      await create(root, artifact.path, artifact.content);
    return await run({ root, control });
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
}

// Independent full-tree observation of test fixtures at quiescent boundaries.
// Readdir records directory entries and never follows symbolic links.
export async function snapshot(root, prefix = "") {
  const entries = [];
  for (const name of (await readdir(join(root, prefix))).sort()) {
    const relative = prefix ? prefix + "/" + name : name;
    const file = join(root, relative);
    const s = await lstat(file, { bigint: true });
    const info = [relative, s.dev, s.ino, s.mode, s.mtimeNs, s.ctimeNs];
    if (s.isSymbolicLink())
      entries.push([...info, "link", await readlink(file)]);
    else if (s.isFile()) entries.push([...info, "file", await readFile(file)]);
    else if (s.isDirectory())
      entries.push([...info, "directory"], ...(await snapshot(root, relative)));
    else entries.push([...info, "other"]);
  }
  return entries;
}

function fold(name) {
  return name.normalize("NFC").toLowerCase();
}

// Test double only: intentionally not a reusable live-filesystem adapter.
export function recordingPort(root) {
  const reads = [];
  const recorded = [];
  return {
    reads,
    recorded,
    record(transition, nextBytes) {
      recorded.push({ transition, nextBytes });
    },
    async observe(relative) {
      reads.push(relative);
      let parent = root;
      const parts = relative.split("/");
      for (const [index, part] of parts.entries()) {
        const matching = (await readdir(parent)).filter(
          (name) => fold(name) === fold(part),
        );
        if (matching.length === 0) return { kind: "absent" };
        if (matching.length !== 1 || matching[0] !== part)
          return { kind: "blocked" };
        const entry = join(parent, part);
        const s = await lstat(entry);
        if (index === parts.length - 1) {
          return s.isFile() && s.nlink === 1
            ? { kind: "file", bytes: await readFile(entry) }
            : { kind: "blocked" };
        }
        if (!s.isDirectory()) return { kind: "blocked" };
        parent = entry;
      }
      throw new Error("No path segments observed");
    },
  };
}
