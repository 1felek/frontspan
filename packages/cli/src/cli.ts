import { Command, CommanderError, Option } from "commander";
import { diagnoseProject, type DoctorData } from "./doctor.js";
import { validateProject, type LoadPresetEvidence } from "./validation.js";

type CliContext = Readonly<{
  version: string;
  nodeVersion: string;
  resolveRoot: (explicitRoot: string | undefined) => string;
  readEnvironmentProfile: () => string | undefined;
  loadPresetEvidence: (
    projectRoot: string,
    evidenceFile: string,
  ) => ReturnType<LoadPresetEvidence>;
  writeOut: (text: string) => void;
  writeErr: (text: string) => void;
}>;

type GlobalOptions = {
  cwd?: string;
  env?: string;
  json?: boolean;
  version?: boolean;
  presetEvidence?: string;
};
type ReadOnlyCommand = "validate" | "doctor";
type Diagnostic = Readonly<{
  code: string;
  message: string;
  severity: "error";
}>;
type Outcome =
  | {
      ok: true;
      command: "help";
      diagnostics: [];
      data: { text: string };
    }
  | {
      ok: true;
      command: "version";
      diagnostics: [];
      data: { version: string };
    }
  | {
      ok: true;
      command: "validate";
      diagnostics: [];
      data: { profile: string | null };
    }
  | {
      ok: false;
      command: "validate" | "cli";
      diagnostics: readonly Diagnostic[];
    }
  | {
      ok: boolean;
      command: "doctor";
      diagnostics: readonly Diagnostic[];
      data: DoctorData;
    };

function failure(
  command: "validate" | "cli",
  code: string,
  message: string,
): Outcome {
  return {
    ok: false,
    command,
    diagnostics: [{ code, severity: "error", message }],
  };
}

function report(outcome: Outcome, json: boolean, context: CliContext): 0 | 2 {
  if (json) {
    context.writeOut(JSON.stringify({ schemaVersion: 1, ...outcome }) + "\n");
  } else if (!outcome.ok) {
    for (const { code, message } of outcome.diagnostics) {
      context.writeErr(`${code}: ${message}\n`);
    }
  } else {
    switch (outcome.command) {
      case "help":
        context.writeOut(outcome.data.text);
        break;
      case "version":
        context.writeOut(`${outcome.data.version}\n`);
        break;
      case "validate":
        context.writeOut(
          `Configuration is valid (${outcome.data.profile === null ? "base config" : `profile: ${outcome.data.profile}`}).\n`,
        );
        break;
      case "doctor":
        context.writeOut("Local project and configuration checks passed.\n");
        break;
    }
  }
  return outcome.ok ? 0 : 2;
}

export async function runCli(
  args: readonly string[],
  context: CliContext,
): Promise<0 | 2> {
  let outcome: Outcome | undefined;
  let helpText = "";
  let missingSelectionValue = false;
  let evidenceSelections = 0;
  const selectionValue = (value: string) => {
    if (value.trim() === "") missingSelectionValue = true;
    return value;
  };
  const program = new Command("frontspan")
    .description("Frontspan offline project tools")
    // Let Commander finish parsing other flags before reporting a missing value.
    .addOption(
      new Option(
        "--cwd [project-root]",
        "select the project root (default: current directory)",
      )
        .preset("")
        .argParser(selectionValue),
    )
    .addOption(
      new Option("--env [profile]", "select a configuration profile")
        .preset("")
        .argParser(selectionValue),
    )
    .addOption(
      new Option(
        "--preset-evidence [absolute-file]",
        "verify an explicit approval bundle (validate or doctor only)",
      )
        .preset("")
        .argParser((value: string) => {
          evidenceSelections++;
          return selectionValue(value);
        }),
    )
    .option("--json", "write one versioned JSON result to stdout")
    // Defer version output until all global options (including --json) are parsed.
    .option("-V, --version", "output the CLI version")
    .helpCommand(false)
    .configureHelp({
      showGlobalOptions: true,
      optionTerm: (option) => {
        if (option.long === "--cwd") return "--cwd <project-root>";
        if (option.long === "--env") return "--env <profile>";
        if (option.long === "--preset-evidence")
          return "--preset-evidence <absolute-file>";
        return option.flags;
      },
    })
    .configureOutput({
      writeOut: (text) => {
        helpText += text;
      },
      // Commander errors can quote arbitrary argv. Report only fixed diagnostics.
      writeErr: () => {},
      getOutHelpWidth: () => 80,
      getErrHelpWidth: () => 80,
      getOutHasColors: () => false,
      getErrHasColors: () => false,
    })
    .showSuggestionAfterError(false)
    .exitOverride();

  const options = () => program.opts<GlobalOptions>();
  program.hook("preAction", (_root, action) => {
    if (missingSelectionValue || evidenceSelections > 1) {
      program.error(
        "A selection value is missing or was provided more than once.",
      );
    }
    if (
      evidenceSelections &&
      (options().version || !["validate", "doctor"].includes(action.name()))
    ) {
      program.error("Use --preset-evidence only with validate or doctor.");
    }
  });
  const help = (text: string): Outcome => ({
    ok: true,
    command: "help",
    diagnostics: [],
    data: { text },
  });
  const version = (): Outcome => ({
    ok: true,
    command: "version",
    diagnostics: [],
    data: { version: context.version },
  });

  const check = async (command: ReadOnlyCommand): Promise<void> => {
    const { cwd, env, presetEvidence, version: showVersion } = options();
    if (showVersion) {
      outcome = version();
      return;
    }
    const request = {
      projectRoot: context.resolveRoot(cwd),
      profile: env,
      environmentProfile: context.readEnvironmentProfile(),
    };
    const loadPresetEvidence: LoadPresetEvidence = async (root) =>
      presetEvidence === undefined
        ? { evidence: [] }
        : context.loadPresetEvidence(root, presetEvidence);
    if (command === "doctor") {
      const result = await diagnoseProject(
        request,
        context.nodeVersion,
        loadPresetEvidence,
      );
      outcome = { command, ...result };
      return;
    }
    const result = await validateProject(request, loadPresetEvidence);
    if (!result.ok) {
      outcome = { ok: false, command, diagnostics: result.diagnostics };
    } else {
      outcome = {
        ok: true,
        command,
        diagnostics: [],
        data: { profile: result.profile },
      };
    }
  };

  program
    .command("validate")
    .description("validate configuration and policy offline")
    .action(() => check("validate"));
  program
    .command("doctor")
    .description("inspect the local Next.js project and configuration offline")
    .action(() => check("doctor"));
  program
    .command("help [command]")
    .description("display help for a command")
    .action((name: string | undefined) => {
      const target =
        name === undefined
          ? program
          : program.commands.find((cmd) => cmd.name() === name);
      if (target === undefined) return program.error("Unknown help target.");
      outcome = help(target.helpInformation());
    });
  program.action(() => {
    outcome = options().version ? version() : help(program.helpInformation());
  });

  const unexpected = () =>
    failure("cli", "CLI_FAILED", "Could not complete the command.");
  try {
    await program.parseAsync([...args], { from: "user" });
  } catch (error) {
    if (error instanceof CommanderError) {
      outcome =
        error.exitCode === 0 && helpText
          ? help(helpText)
          : failure(
              "cli",
              "CLI_USAGE",
              "Invalid arguments. Run frontspan --help for usage.",
            );
    } else {
      outcome = unexpected();
    }
  }
  return report(outcome ?? unexpected(), options().json === true, context);
}
