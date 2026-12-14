import { spawn } from "node:child_process";
import { once } from "node:events";
import { realpath, stat } from "node:fs/promises";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import { createStudioReadService } from "./studio-service.js";

export function runBrowserOpener(
  command,
  args,
  signal,
  { handoffAfterMs = 10_000, allowPending = false, onLateFailure } = {},
) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      stdio: "ignore",
      windowsHide: true,
      signal,
    });
    // Native error text can include the fragment/one-time code.
    let pending = false;
    const failure = () => {
      if (!pending)
        reject(new Error("Could not hand off to the local browser"));
      else if (!signal.aborted) onLateFailure?.();
    };
    const timer = setTimeout(() => {
      if (allowPending && child.pid !== undefined) {
        // xdg-open may stay alive as long as the desktop browser does.
        pending = true;
        child.unref();
        resolve("pending");
      } else {
        child.kill("SIGKILL");
        failure();
      }
    }, handoffAfterMs);
    child.once("error", () => {
      clearTimeout(timer);
      failure();
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve("opened");
      else failure();
    });
  });
}

function openBrowser(url, signal, onLateFailure) {
  switch (process.platform) {
    case "darwin":
      return runBrowserOpener("/usr/bin/open", [url], signal);
    case "linux":
      return runBrowserOpener("xdg-open", [url], signal, {
        allowPending: true,
        onLateFailure,
      });
    case "win32":
      return runBrowserOpener(
        "rundll32.exe",
        ["url.dll,FileProtocolHandler", url],
        signal,
      );
    default:
      throw new Error("Unsupported browser launcher");
  }
}

export async function launchStudio(request, loadEvidence, cliVersion) {
  const entry = "@frontspan/studio/server";
  const report = (message) => {
    process.stderr.write(message + "\n");
    return 2;
  };
  try {
    import.meta.resolve(entry);
  } catch (error) {
    if (
      error?.code === "ERR_MODULE_NOT_FOUND" &&
      error.message.startsWith(
        "Cannot find package '@frontspan/studio' imported from ",
      )
    )
      return report(
        `STUDIO_MISSING: Explicitly install @frontspan/studio@${cliVersion} to use Studio.`,
      );
    return report(
      "STUDIO_BROKEN: The installed Studio package has no usable server entry.",
    );
  }
  let studio;
  try {
    studio = await import(entry);
    if (
      typeof studio.startStudio !== "function" ||
      typeof studio.studioVersion !== "string"
    )
      throw new Error("Invalid Studio entry");
  } catch {
    return report("STUDIO_BROKEN: The installed Studio server could not load.");
  }
  if (studio.studioVersion !== cliVersion)
    return report(
      `STUDIO_VERSION: Explicitly install @frontspan/studio@${cliVersion} to match the CLI.`,
    );

  const controller = new globalThis.AbortController();
  let interrupted = false;
  let openerFailed = false;
  const onLateOpenerFailure = () => {
    openerFailed = true;
    controller.abort();
  };
  const reportOpenerFailure = () =>
    report(
      "STUDIO_START_FAILED: Could not open the local browser. Retry with --no-open.",
    );
  const interrupt = () => {
    interrupted = true;
    controller.abort();
  };
  const terminate = () => controller.abort();
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  let server;
  try {
    const projectRoot = await realpath(request.projectRoot);
    if (!(await stat(projectRoot)).isDirectory())
      throw new Error("Invalid project root");
    const service = createStudioReadService(
      { ...request, projectRoot },
      loadEvidence,
    );
    server = await studio.startStudio({
      service,
      port: request.port,
      signal: controller.signal,
      launch: async ({ origin, pairingCode }) => {
        if (request.noOpen) {
          process.stdout.write(
            `Studio: ${origin}\nPairing code: ${pairingCode}\n`,
          );
        } else {
          const handoff = await openBrowser(
            `${origin}/#${encodeURIComponent(pairingCode)}`,
            controller.signal,
            onLateOpenerFailure,
          );
          if (handoff === "pending") {
            process.stderr.write(
              "Studio: Browser handoff is still running. If no page opens, stop Studio and retry with --no-open.\n",
            );
          }
          process.stdout.write(`Studio: ${origin}\n`);
        }
      },
    });
    if (!controller.signal.aborted) await once(controller.signal, "abort");
    if (openerFailed) return reportOpenerFailure();
    return interrupted ? 130 : 0;
  } catch {
    if (openerFailed) return reportOpenerFailure();
    if (controller.signal.aborted) return interrupted ? 130 : 0;
    return report(
      "STUDIO_START_FAILED: Could not start local Studio. Check the project root, port and installation, or retry with --no-open.",
    );
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    await server?.close();
  }
}
