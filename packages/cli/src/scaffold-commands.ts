import { Option, type Command } from "commander";
import type { ScaffoldServiceRequest } from "./scaffold/service.js";
import type { LoadPresetEvidence } from "./validation.js";

export type ScaffoldOperation = ScaffoldServiceRequest["operation"];

type Controls = {
  cwd?: string;
  env?: string;
  apply?: boolean;
  approve?: string;
  packageManager?: string;
  version?: boolean;
};

type CommandServices = Readonly<{
  localGenerate?: boolean;
  resolveRoot: (root: string | undefined) => string;
  readValidationSelection: () => {
    profile?: string;
    environmentProfile?: string;
  };
  loadPresetEvidence: LoadPresetEvidence;
  showVersion: () => void;
  run: (
    request: ScaffoldServiceRequest,
    loadPresetEvidence: LoadPresetEvidence,
  ) => Promise<void>;
}>;

const commands: Readonly<Record<ScaffoldOperation, string>> = {
  init: "preview Frontspan configuration for an existing project",
  create: "preview a new project from the shipped scaffold",
  add: "preview adding a Frontspan module to an existing project",
};

export function isScaffoldOperation(name: string): name is ScaffoldOperation {
  return Object.hasOwn(commands, name);
}

export function registerScaffoldCommands(
  program: Command,
  services: CommandServices,
): void {
  let applyCount = 0;
  let approvalCount = 0;
  let managerCount = 0;
  // Parse shared options together: a missing value must not consume --json or
  // borrow a later positional argument after the root removes that flag.
  program
    .option(
      "--apply",
      services.localGenerate
        ? "apply with terminal consent (generate) or an exact digest (init, create, add)"
        : "apply a reviewed scaffold plan (init, create or add)",
    )
    .on("option:apply", () => {
      applyCount++;
    });
  program
    .addOption(
      new Option("--approve [digest]", "approve the exact scaffold plan digest")
        .preset("")
        .argParser((value: string) => {
          approvalCount++;
          return value;
        }),
    )
    .addOption(
      new Option(
        "--package-manager [manager]",
        "select npm or pnpm for scaffolding",
      )
        .preset("")
        .argParser((value: string) => {
          managerCount++;
          return value;
        }),
    );

  const options = () => program.opts<Controls>();
  program.hook("preAction", (_root, action) => {
    const { apply, approve, env, packageManager, version } = options();
    if (services.localGenerate && action.name() === "generate") {
      if (applyCount > 1 || approvalCount || managerCount)
        program.error("Local generation uses terminal consent only.");
      return;
    }
    if (
      (applyCount || approvalCount || managerCount) &&
      (version || !isScaffoldOperation(action.name()))
    ) {
      program.error("Scaffold options require init, create or add.");
    }
    if (
      !version &&
      env !== undefined &&
      (action.name() === "init" || action.name() === "create")
    ) {
      program.error("Only add can select an existing configuration profile.");
    }
    if (applyCount > 1 || approvalCount > 1 || managerCount > 1) {
      program.error("Specify each scaffold control at most once.");
    }
    if (
      apply === true
        ? !approve || !/^sha256:[0-9a-f]{64}(?![\s\S])/u.test(approve)
        : approve !== undefined
    ) {
      program.error(
        "Apply requires both --apply and --approve with an exact plan digest.",
      );
    }
    if (
      packageManager !== undefined &&
      packageManager !== "npm" &&
      packageManager !== "pnpm"
    ) {
      program.error("Select npm or pnpm with --package-manager.");
    }
  });

  const dispatch = async (operation: ScaffoldOperation, argument?: string) => {
    if (options().version) {
      services.showVersion();
      return;
    }
    if (
      operation === "create" &&
      (!argument || !/^[a-z][a-z0-9-]{0,62}(?![\s\S])/u.test(argument))
    ) {
      return program.error(
        "Create requires a project name that is a lowercase slug.",
      );
    }
    if (operation === "add" && !argument?.trim()) {
      return program.error("Add requires a module name.");
    }
    const { cwd, apply, approve, packageManager } = options();
    const selectedRoot = services.resolveRoot(cwd);
    const projectRoot =
      operation === "create"
        ? services.resolveRoot(`${selectedRoot}/${argument}`)
        : selectedRoot;
    await services.run(
      {
        projectRoot,
        operation,
        ...(operation === "create" ? { projectName: argument } : {}),
        modules:
          operation === "add" && argument !== undefined ? [argument] : [],
        ...(packageManager === "npm" || packageManager === "pnpm"
          ? { packageManager }
          : {}),
        ...(operation === "add" ? services.readValidationSelection() : {}),
        ...(apply === true ? { apply: true, approvedDigest: approve } : {}),
      },
      services.loadPresetEvidence,
    );
  };

  program
    .command("init")
    .description(commands.init)
    .action(() => dispatch("init"));
  program
    .command("create <name>")
    .description(commands.create)
    .action((name: string) => dispatch("create", name));
  program
    .command("add <module>")
    .description(commands.add)
    .action((module: string) => dispatch("add", module));
}
