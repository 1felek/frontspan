import { execPath } from "node:process";
import { expect, test } from "vitest";
import { runBrowserOpener } from "../dist/studio-launch.mjs";

test("detects opener exit failure without exposing its output or arguments", async () => {
  const signal = new globalThis.AbortController().signal;
  await expect(
    runBrowserOpener(execPath, ["-e", "process.exitCode = 0"], signal),
  ).resolves.toBe("opened");
  await expect(
    runBrowserOpener(
      execPath,
      ["-e", "console.error('not-for-terminal'); process.exitCode = 1"],
      signal,
    ),
  ).rejects.toThrow(/^Could not hand off to the local browser$/u);
});

test("cancels the opener handoff when Studio shuts down", async () => {
  const controller = new globalThis.AbortController();
  const launch = runBrowserOpener(
    execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    controller.signal,
  );
  controller.abort();
  await expect(launch).rejects.toThrow(
    /^Could not hand off to the local browser$/u,
  );
});

test("does not terminate Studio for an indeterminate Linux opener handoff", async () => {
  const controller = new globalThis.AbortController();
  try {
    const result = await runBrowserOpener(
      execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      controller.signal,
      { handoffAfterMs: 25, allowPending: true },
    );
    expect(result).toBe("pending");
  } finally {
    controller.abort();
  }
});

test("reports a confirmed nonzero opener exit after the pending threshold", async () => {
  const controller = new globalThis.AbortController();
  try {
    const lateFailure = Promise.withResolvers();
    const result = await runBrowserOpener(
      execPath,
      ["-e", "setTimeout(() => { process.exitCode = 1; }, 100)"],
      controller.signal,
      {
        handoffAfterMs: 25,
        allowPending: true,
        onLateFailure: lateFailure.resolve,
      },
    );
    expect(result).toBe("pending");
    await lateFailure.promise;
  } finally {
    controller.abort();
  }
});
