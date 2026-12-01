import {
  applyConfigPlan,
  inspectRevision,
  prepareConfigApply,
  previewConfigEdit,
} from "@frontspan/core/config-writer";
import type { LoadPresetEvidence, ValidationRequest } from "../validation.js";
import {
  captureScaffoldFiles,
  checkScaffoldManifest,
  replaceScaffoldManifest,
  scaffoldDigest,
} from "./apply-io.mjs";
import { applyCreation, previewCreation } from "./exclusive-create.mjs";
import { inspectProject } from "./inspect.js";
import { previewManifestAdditions } from "./manifest-plan.js";
import { parseManifest, record } from "./manifest.js";
import type { PackageManager, ProjectInspection } from "./model.js";
import { configPath } from "./paths.js";
import {
  planScaffold,
  type ApprovedScaffoldInputs,
  type ScaffoldPreview,
  type ScaffoldRequest,
} from "./plan.js";
import {
  existingProjectSlug,
  materializeScaffoldCreation,
} from "./synthetic-template.js";

export type ScaffoldServiceRequest = ValidationRequest &
  ScaffoldRequest &
  Readonly<{
    projectName?: string;
    packageManager?: PackageManager;
    apply?: boolean;
    approvedDigest?: string;
  }>;

type Preparation = Extract<
  Awaited<ReturnType<typeof prepareConfigApply>>,
  { ok: true }
>;
type ConfigReceipt = NonNullable<Preparation["receipt"]>;

// Private integration/verification inputs. The installed CLI does not accept
// installer functions, artifact references or recovery receipts from argv.
type TrustedScaffoldInputs = Readonly<{
  approvedInputs?: ApprovedScaffoldInputs;
  retainConfigReceipt?: (receipt: ConfigReceipt) => Promise<void>;
  fixtureInstall?: Readonly<{
    manager: PackageManager;
    artifactDigest: string;
    consent: boolean;
    verify: () => Promise<void>;
    install: (verifiedRoot: string) => Promise<void>;
  }>;
}>;

const messages = {
  SCAFFOLD_CONFLICT:
    "The selected project, package files or authored configuration changed or do not support this plan.",
  SCAFFOLD_APPROVAL_REQUIRED:
    "Apply requires explicit opt-in and the exact digest from a current preview.",
  SCAFFOLD_STALE_PLAN:
    "The approved scaffold digest no longer matches. Preview again before applying.",
  SCAFFOLD_PARTIAL:
    "Scaffold apply stopped after changes may have landed. Inspect the reported steps and preserve changed files; do not retry automatically.",
  SCAFFOLD_PRESET_EVIDENCE:
    "Could not verify the approved preset evidence for this scaffold plan.",
  SCAFFOLD_INSTALL_UNAVAILABLE:
    "Offline fixture installation did not start because approved artifacts or project inputs no longer match.",
  SCAFFOLD_INSTALL_CONSENT:
    "The local fixture installation requires separate explicit consent.",
  SCAFFOLD_INSTALL_PARTIAL:
    "Offline fixture installation failed or may have partially changed package-manager state. No automatic rollback was attempted.",
  SCAFFOLD_RECEIPT_REQUIRED:
    "Configuration replacement needs a trusted caller that can retain the recovery receipt. No changes were made.",
} as const;

type Step = "create" | "config" | "manifest" | "install";
type StepState = "planned" | "completed" | "failed";
export type ScaffoldOutcome = Readonly<{
  status: "preview" | "applied" | "blocked" | "partial";
  diagnostics: readonly { code: string; message: string; severity: "error" }[];
  planDigest?: string;
  data?: {
    preview: ScaffoldPreview;
    steps: readonly { step: Step; state: StepState }[];
    created: readonly string[];
    incomplete: string | null;
  };
}>;

const isDigest = (value: string | undefined) =>
  value !== undefined && /^sha256:[0-9a-f]{64}(?![\s\S])/u.test(value);
const diag = (code: keyof typeof messages) => ({
  code,
  message: messages[code],
  severity: "error" as const,
});

function postWriteFacts(facts: ProjectInspection) {
  // Exact manifest bytes cover declaration fields. Installation identity and
  // the rest of the inspected project must not drift between the write steps.
  return JSON.stringify([
    { ...facts, config: undefined, frontspan: undefined },
    Object.entries(facts.frontspan).map(([name, entry]) => [
      name,
      entry?.installation,
      entry?.installedVersion,
    ]),
  ]);
}

function mergeConfigModules(text: string, preview: ScaffoldPreview): string {
  const current = parseManifest(text);
  const modules = record(current.modules) ?? {};
  const enabled = ["codegen", "query", "validation", "bff"].filter(
    (module) =>
      preview.modules.some((selected) => selected === module) &&
      modules[module] !== true,
  );
  return enabled.length
    ? `${JSON.stringify({ ...current, modules: { ...modules, ...Object.fromEntries(enabled.map((module) => [module, true])) } }, null, 2)}\n`
    : text;
}

export async function runScaffold(
  {
    projectRoot,
    operation,
    projectName,
    modules,
    packageManager,
    profile,
    environmentProfile,
    apply = false,
    approvedDigest,
  }: ScaffoldServiceRequest,
  loadPresetEvidence: LoadPresetEvidence,
  {
    approvedInputs,
    retainConfigReceipt,
    fixtureInstall,
  }: TrustedScaffoldInputs = {},
): Promise<ScaffoldOutcome> {
  if (
    apply !== (approvedDigest !== undefined) ||
    (apply && !isDigest(approvedDigest))
  )
    return {
      status: "blocked",
      diagnostics: [diag("SCAFFOLD_APPROVAL_REQUIRED")],
    };
  const options = { packageManager };
  const facts = await inspectProject(projectRoot, options);
  const preview = planScaffold(facts, { operation, modules }, approvedInputs);
  const steps: { step: Step; state: StepState }[] = [];
  let created: readonly string[] = [];
  let incomplete: string | null = null;
  const data = () => ({ preview, steps, created, incomplete });
  const block = (code: keyof typeof messages): ScaffoldOutcome => ({
    status: "blocked",
    diagnostics: [diag(code)],
    data: data(),
  });
  const partial = (code: keyof typeof messages): ScaffoldOutcome => ({
    status: "partial",
    diagnostics: [diag(code)],
    data: data(),
  });
  const mark = (step: Step, state: StepState) => {
    const slot = steps.find((entry) => entry.step === step);
    if (slot) slot.state = state;
  };
  if (preview.status === "blocked")
    return {
      status: "blocked",
      diagnostics: preview.diagnostics.map(({ code, message }) => ({
        code,
        message,
        severity: "error",
      })),
      data: data(),
    };

  let approval: Awaited<ReturnType<LoadPresetEvidence>>;
  try {
    approval = await loadPresetEvidence(projectRoot);
    await approval.verifyInstall?.();
    if (operation !== "add" && approval.evidence.length)
      return block("SCAFFOLD_PRESET_EVIDENCE");
    if (fixtureInstall && approval.evidence.length)
      return block("SCAFFOLD_PRESET_EVIDENCE");
  } catch {
    return block("SCAFFOLD_PRESET_EVIDENCE");
  }
  if (
    operation !== "add" &&
    (profile !== undefined || environmentProfile !== undefined)
  )
    return block("SCAFFOLD_CONFLICT");
  const effective = {
    evidence: approval.evidence,
    profile,
    environmentProfile,
  };

  try {
    const snapshot =
      operation === "create"
        ? null
        : await captureScaffoldFiles(projectRoot, operation === "add");
    const root = snapshot?.canonical ?? projectRoot;
    const edits = snapshot
      ? previewManifestAdditions(snapshot.manifest, preview)
      : null;
    if (edits && !edits.ok) return block("SCAFFOLD_CONFLICT");
    const manifest = edits?.changed ? edits.text : null;
    const checkManifest = async () => {
      if (snapshot && manifest !== null)
        await checkScaffoldManifest(
          root,
          snapshot.identity,
          snapshot.manifest,
          manifest,
        );
    };
    await checkManifest();
    const setup =
      operation === "add"
        ? null
        : materializeScaffoldCreation(
            preview,
            projectName ??
              (snapshot
                ? existingProjectSlug(parseManifest(snapshot.manifest).name)
                : ""),
          );
    const projectRevision = async () => {
      if (
        JSON.stringify(await inspectProject(projectRoot, options)) !==
        JSON.stringify(facts)
      )
        throw new Error("Scaffold facts changed");
      const next = snapshot
        ? (await captureScaffoldFiles(projectRoot, operation === "add"))
            .revision
        : null;
      if (snapshot && next !== snapshot.revision)
        throw new Error("Scaffold revision changed");
      return scaffoldDigest(JSON.stringify([facts, next]));
    };
    const creation =
      setup && operation !== "add"
        ? { root, operation, files: setup, inspectRevision: projectRevision }
        : null;
    if (operation !== "add" && !creation) return block("SCAFFOLD_CONFLICT");
    const createPlan = creation ? await previewCreation(creation) : null;
    if (createPlan && !createPlan.ok) return block("SCAFFOLD_CONFLICT");

    let configPlan:
      | Extract<
          Awaited<ReturnType<typeof previewConfigEdit>>,
          { ok: true }
        >["plan"]
      | null = null;
    if (snapshot?.config !== null && snapshot?.config !== undefined) {
      const revision = await inspectRevision(root, effective);
      if (!revision.ok) return block("SCAFFOLD_CONFLICT");
      const before = scaffoldDigest(snapshot.config);
      if (
        !revision.documents.some(
          (doc) => doc.file === configPath && doc.digest === before,
        )
      )
        return block("SCAFFOLD_CONFLICT");
      const result = await previewConfigEdit(root, effective, {
        baseRevision: revision.revision,
        edits: [
          {
            file: configPath,
            expectedDigest: before,
            text: mergeConfigModules(snapshot.config, preview),
          },
        ],
      });
      if (!result.ok) return block("SCAFFOLD_CONFLICT");
      configPlan = result.plan;
    }

    if (
      fixtureInstall &&
      (fixtureInstall.manager !== preview.packageManager ||
        !isDigest(fixtureInstall.artifactDigest))
    )
      return block("SCAFFOLD_CONFLICT");
    await fixtureInstall?.verify();
    const revision = await projectRevision();
    await approval.verifyInstall?.();
    const planDigest = scaffoldDigest(
      JSON.stringify([
        "frontspan.scaffold.v1",
        preview,
        revision,
        createPlan?.planDigest ?? null,
        configPlan?.digest ?? null,
        manifest === null ? null : scaffoldDigest(manifest),
        fixtureInstall?.artifactDigest ?? null,
        effective,
      ]),
    );
    if (creation) steps.push({ step: "create", state: "planned" });
    if (configPlan?.changes.length)
      steps.push({ step: "config", state: "planned" });
    if (manifest !== null) steps.push({ step: "manifest", state: "planned" });
    if (fixtureInstall) steps.push({ step: "install", state: "planned" });
    if (!apply)
      return { status: "preview", diagnostics: [], planDigest, data: data() };
    if (approvedDigest !== planDigest) return block("SCAFFOLD_STALE_PLAN");
    if (fixtureInstall && !fixtureInstall.consent)
      return block("SCAFFOLD_INSTALL_CONSENT");
    let receipt: ConfigReceipt | null = null;
    if (configPlan?.changes.length) {
      if (!retainConfigReceipt) return block("SCAFFOLD_RECEIPT_REQUIRED");
      const prepared = await prepareConfigApply(
        root,
        effective,
        configPlan,
        configPlan.digest,
      );
      if (!prepared.ok || !prepared.receipt) return block("SCAFFOLD_CONFLICT");
      receipt = prepared.receipt;
      await retainConfigReceipt(receipt);
    }
    await projectRevision();
    await approval.verifyInstall?.();
    await checkManifest();
    if (configPlan && !configPlan.changes.length) {
      const result = await applyConfigPlan(
        root,
        effective,
        configPlan,
        configPlan.digest,
        null,
      );
      if (!result.ok) return block("SCAFFOLD_CONFLICT");
    }

    // Each subsystem has its own authority. Later steps match the expected
    // post-state of successful earlier steps before performing more writes.
    const checkAfterConfig = async (expectedManifest: string) => {
      const current = await captureScaffoldFiles(root, true);
      if (snapshot) {
        const inspected = await inspectProject(projectRoot, options);
        if (
          inspected.config !== "file" ||
          postWriteFacts(inspected) !== postWriteFacts(facts)
        )
          throw new Error("Scaffold target facts changed");
      }
      if (
        current.manifest !== expectedManifest ||
        (snapshot
          ? current.identity !== snapshot.identity ||
            JSON.stringify(current.locks) !== JSON.stringify(snapshot.locks)
          : current.locks.some(([, hash]) => hash !== null))
      )
        throw new Error("Scaffold package inputs changed");
      if (configPlan) {
        const revision = await inspectRevision(root, effective);
        if (!revision.ok || revision.revision !== configPlan.resultRevision)
          throw new Error("Authored revision changed");
      } else if (
        current.config !== setup?.find(({ path }) => path === configPath)?.text
      ) {
        throw new Error("Created config changed");
      }
      await approval.verifyInstall?.();
    };

    let verifyCreatedProject: (() => Promise<string>) | undefined;
    if (creation && createPlan) {
      const result = await applyCreation(creation, createPlan.planDigest);
      created = result.created;
      if (!result.ok) {
        incomplete = result.incomplete;
        mark("create", "failed");
        return result.reason === "partial-creation"
          ? partial("SCAFFOLD_PARTIAL")
          : block("SCAFFOLD_CONFLICT");
      }
      verifyCreatedProject = result.verifyCreatedProject;
      mark("create", "completed");
    }
    if (configPlan?.changes.length) {
      const result = await applyConfigPlan(
        root,
        effective,
        configPlan,
        configPlan.digest,
        receipt,
      );
      if (!result.ok) {
        mark("config", "failed");
        // The core service can report conflict after a replacement when
        // post-write revalidation fails. Never claim no changes in that case.
        return result.reason === "conflict" ||
          result.reason === "recovery-required"
          ? partial("SCAFFOLD_PARTIAL")
          : block("SCAFFOLD_CONFLICT");
      }
      mark("config", "completed");
    }
    if (snapshot && manifest !== null) {
      try {
        const revalidate = () => checkAfterConfig(snapshot.manifest);
        await revalidate();
        await replaceScaffoldManifest(
          root,
          snapshot.identity,
          snapshot.manifest,
          manifest,
          revalidate,
        );
        mark("manifest", "completed");
      } catch {
        mark("manifest", "failed");
        return steps.some(({ state }) => state === "completed")
          ? partial("SCAFFOLD_PARTIAL")
          : block("SCAFFOLD_CONFLICT");
      }
    }
    if (fixtureInstall) {
      let installRoot = root;
      try {
        await fixtureInstall.verify();
        const expected =
          manifest ??
          snapshot?.manifest ??
          setup?.find(({ path }) => path === "package.json")?.text;
        if (expected === undefined)
          throw new Error("Missing reviewed fixture manifest");
        await checkAfterConfig(expected);
        if (operation === "create") {
          const inspected = await inspectProject(projectRoot, {
            packageManager: fixtureInstall.manager,
          });
          if (
            inspected.workspace !== "standalone" ||
            inspected.packageManager !== fixtureInstall.manager ||
            !verifyCreatedProject
          )
            throw new Error("Created scaffold workspace changed");
          installRoot = await verifyCreatedProject();
        }
      } catch {
        mark("install", "failed");
        return steps.some(({ state }) => state === "completed")
          ? partial("SCAFFOLD_INSTALL_UNAVAILABLE")
          : block("SCAFFOLD_INSTALL_UNAVAILABLE");
      }
      try {
        await fixtureInstall.install(installRoot);
        mark("install", "completed");
      } catch {
        mark("install", "failed");
        return partial("SCAFFOLD_INSTALL_PARTIAL");
      }
    }
    return { status: "applied", diagnostics: [], planDigest, data: data() };
  } catch {
    return steps.some(({ state }) => state === "completed")
      ? partial("SCAFFOLD_PARTIAL")
      : block("SCAFFOLD_CONFLICT");
  }
}
