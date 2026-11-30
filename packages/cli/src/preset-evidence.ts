import type { FrozenPresetEvidence } from "@frontspan/core/config";
import {
  exists,
  lockfileDigest,
  projectFile,
  readJsonText,
  verifyInstallMarkers,
  verifyLayout,
  verifyRoots,
} from "./preset-evidence-io.mjs";
import {
  dependencyDeclarations,
  overriddenPackages,
  parseManifest,
  record,
  validDependencySections,
} from "./scaffold/manifest.js";
import { stableVersion } from "./scaffold/model.js";
import type { PresetApproval } from "./validation.js";

const lockfiles = { npm: "package-lock.json", pnpm: "pnpm-lock.yaml" } as const;
const installMarkers = [
  ...Object.values(lockfiles),
  "npm-shrinkwrap.json",
  "pnpm-workspace.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
] as const;

const isDigest = (value: unknown): value is string =>
  typeof value === "string" && /^sha256:[0-9a-f]{64}(?![\s\S])/u.test(value);

function invalid(): never {
  throw new Error("Invalid or unsupported preset evidence");
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]) {
  return (
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function parseBundle(text: string) {
  const bundle = parseManifest(text);
  const {
    schemaVersion,
    packageManager,
    lockfileDigest: expectedLockfileDigest,
    presets,
  } = bundle;
  if (
    !exactKeys(bundle, [
      "schemaVersion",
      "packageManager",
      "lockfileDigest",
      "presets",
    ]) ||
    schemaVersion !== 1 ||
    (packageManager !== "npm" && packageManager !== "pnpm") ||
    !isDigest(expectedLockfileDigest) ||
    !Array.isArray(presets) ||
    presets.length > 512
  )
    invalid();

  const seen = new Set<string>();
  const evidence = (presets as unknown[]).map((item) => {
    const entry = record(item);
    if (
      !entry ||
      !exactKeys(entry, [
        "package",
        "version",
        "packageDirectory",
        "expectedDigest",
      ])
    )
      invalid();
    const { package: name, version, packageDirectory, expectedDigest } = entry;
    if (
      typeof name !== "string" ||
      name.length > 214 ||
      !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?![\s\S])/u.test(
        name,
      ) ||
      typeof version !== "string" ||
      !stableVersion(version) ||
      !isDigest(expectedDigest) ||
      seen.has(name)
    )
      invalid();
    seen.add(name);
    const capsule = `${name.replace("/", "+")}@${version}`;
    const storePath = `.pnpm/${capsule}/node_modules/${name}`;
    const expectedLink =
      packageManager === "npm"
        ? null
        : `${name.startsWith("@") ? "../" : ""}${storePath}`;
    const expectedDirectory = `node_modules/${packageManager === "npm" ? name : storePath}`;
    if (packageDirectory !== expectedDirectory) invalid();
    return {
      expectedLink,
      evidence: {
        package: name,
        version,
        packageDirectory,
        expectedDigest,
      } satisfies FrozenPresetEvidence,
    };
  });
  return { packageManager, expectedLockfileDigest, evidence } as const;
}

async function verifyLocalInstall(
  projectRoot: string,
  {
    packageManager,
    expectedLockfileDigest,
    evidence,
  }: ReturnType<typeof parseBundle>,
): Promise<void> {
  const lockfile = lockfiles[packageManager];
  for (const marker of installMarkers) {
    if (marker !== lockfile && (await exists(projectFile(projectRoot, marker))))
      invalid();
  }
  const manifest = parseManifest(
    await readJsonText(projectFile(projectRoot, "package.json")),
  );
  if (
    Object.hasOwn(manifest, "workspaces") ||
    !validDependencySections(manifest)
  )
    invalid();
  if (Object.hasOwn(manifest, "packageManager")) {
    const pinned =
      typeof manifest.packageManager === "string" &&
      /^(npm|pnpm)@([^+]+)(?:\+sha(?:224|256|384|512)\.[0-9a-f]+)?(?![\s\S])/u.exec(
        manifest.packageManager,
      );
    if (!pinned || pinned[1] !== packageManager || !stableVersion(pinned[2]))
      invalid();
  }
  await verifyInstallMarkers(projectRoot, packageManager);
  const names = evidence.map(({ evidence }) => evidence.package);
  if (overriddenPackages(manifest, names).size) invalid();
  for (const {
    evidence: { package: name, version, packageDirectory },
    expectedLink,
  } of evidence) {
    const [declaration, ...extra] = dependencyDeclarations(manifest, name);
    if (
      !declaration ||
      extra.length ||
      (declaration.section !== "dependencies" &&
        declaration.section !== "devDependencies") ||
      declaration.value !== version
    )
      invalid();
    await verifyLayout(projectRoot, name, packageDirectory, expectedLink);
  }
  if (
    (await lockfileDigest(projectFile(projectRoot, lockfile))) !==
    expectedLockfileDigest
  )
    invalid();
}

export async function loadApprovedPresetEvidence(
  projectRoot: string,
  evidenceFile: string,
): Promise<PresetApproval> {
  const verifyRootIdentity = await verifyRoots(projectRoot, evidenceFile);
  const bundle = parseBundle(await readJsonText(evidenceFile));
  const verifyInstall = async () => {
    await verifyRootIdentity();
    await verifyLocalInstall(projectRoot, bundle);
    await verifyRootIdentity();
  };
  await verifyInstall();
  return {
    evidence: bundle.evidence.map(({ evidence }) => evidence),
    verifyInstall,
  };
}
