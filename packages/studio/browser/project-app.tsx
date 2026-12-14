import { useRef, useState, type SubmitEvent } from "react";
import { createRoot } from "react-dom/client";
import type {
  Classification,
  ConfigFault,
  Diagnostic,
  Preview,
  Project,
} from "../src/rpc.js";
import {
  classificationLabels,
  createProjectClient,
  diagnosticText,
} from "./project-client.ts";
import { createProjectStub, demoCode } from "./project-stub.ts";

type Client = ReturnType<typeof createProjectClient>;
type PairOutcome = Awaited<ReturnType<Client["pair"]>>;
type View =
  | { state: "unpaired"; message?: string }
  | { state: "pairing" | "ready" | "loading" }
  | { state: "loaded"; project: Project }
  | { state: "failed"; message: string; diagnostics?: readonly Diagnostic[] };

const refused = {
  "invalid-config":
    "Configuration is invalid. Fix it outside Studio, then refresh.",
  "evidence-unavailable": "Required project evidence is unavailable.",
  "result-too-large": "The project result exceeds the display limit.",
} satisfies Record<ConfigFault, string>;

function pairingView(result: PairOutcome): View {
  return "paired" in result
    ? { state: "ready" }
    : {
        state: "unpaired",
        message: "Pairing failed. Check the code or open a new Studio session.",
      };
}

function DiagnosticList({
  diagnostics,
}: {
  diagnostics: readonly Diagnostic[];
}) {
  return diagnostics.length === 0 ? (
    <p>No redacted diagnostics.</p>
  ) : (
    <ul>
      {diagnostics.map(({ code, severity }, index) => (
        <li key={`${code}-${index}`}>
          <code>{code}</code> ({severity}): {diagnosticText[code]}
        </li>
      ))}
    </ul>
  );
}

function ProjectView({ project }: { project: Project }) {
  return (
    <>
      <section aria-labelledby="project-heading">
        <h2 id="project-heading">Project</h2>
        <dl>
          <dt>Configuration version</dt>
          <dd>{project.configVersion}</dd>
          <dt>Profile</dt>
          <dd>{project.profile ?? "No profile selected"}</dd>
          <dt>Configuration health</dt>
          <dd>{project.diagnostics.length ? "Errors reported" : "Valid"}</dd>
        </dl>
      </section>
      <section aria-labelledby="resources-heading">
        <h2 id="resources-heading">Declared resources</h2>
        {project.resources.length ? (
          <ul>
            {project.resources.map(({ id }) => (
              <li key={id}>
                <code>{id}</code>
              </li>
            ))}
          </ul>
        ) : (
          <p>No resources declared.</p>
        )}
      </section>
      <section aria-labelledby="endpoints-heading">
        <h2 id="endpoints-heading">Selected endpoints</h2>
        {project.endpoints.length ? (
          <table>
            <thead>
              <tr>
                <th scope="col">Endpoint</th>
                <th scope="col">Resource</th>
                <th scope="col">Mode</th>
              </tr>
            </thead>
            <tbody>
              {project.endpoints.map(({ id, resourceId, mode }) => (
                <tr key={id}>
                  <td>
                    <code>{id}</code>
                  </td>
                  <td>
                    <code>{resourceId}</code>
                  </td>
                  <td>{mode}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p>No endpoints selected.</p>
        )}
      </section>
      <section aria-labelledby="diagnostics-heading">
        <h2 id="diagnostics-heading">Redacted diagnostics</h2>
        <DiagnosticList diagnostics={project.diagnostics} />
      </section>
    </>
  );
}

type SyncOperation = "check" | "preview";
type SyncView =
  | { state: "idle" }
  | { state: "pending"; operation: SyncOperation }
  | { state: "notice"; message: string; diagnostics?: readonly Diagnostic[] }
  | { state: "preview"; preview: Preview };

type SyncResult = Awaited<ReturnType<Client[SyncOperation]>>;
const syncRefused = {
  "evidence-unavailable": "Required evidence is missing or unavailable.",
  "invalid-baseline": "The baseline evidence is invalid.",
  "invalid-transition": "The candidate transition is invalid.",
  "ownership-conflict": "Generated artifacts conflict with the baseline.",
  stale:
    "The project changed during the read. Run the read again for a current result.",
  "result-too-large": "The Sync result exceeds the display limit.",
} satisfies Record<Extract<SyncResult, { ok: false }>["reason"], string>;

function syncOutcome(result: SyncResult): SyncView {
  if ("error" in result) {
    const message =
      result.error === "cancelled"
        ? "Read cancelled."
        : result.error === "busy"
          ? "Studio is busy. The previous read may still be running."
          : result.error === "deadline"
            ? "The read timed out."
            : result.error === "response-too-large"
              ? "The Sync response exceeds the display limit."
              : "Could not complete the Sync read.";
    return { state: "notice", message };
  }
  if (!result.ok)
    return {
      state: "notice",
      message: syncRefused[result.reason],
      diagnostics: result.diagnostics,
    };
  return "status" in result.data
    ? {
        state: "notice",
        message: "Clean: the baseline and owned artifacts match.",
      }
    : { state: "preview", preview: result.data };
}

const classifications = [
  "metadata-only",
  "compatible",
  "review-required",
  "breaking",
] as const satisfies readonly Classification[];

function PreviewDetails({ preview }: { preview: Preview }) {
  return (
    <>
      <dl>
        <dt>Classification</dt>
        <dd>{classificationLabels[preview.classification]}</dd>
        <dt>Exact plan digest</dt>
        <dd>
          <code>{preview.planDigest}</code>
        </dd>
        <dt>Affected artifacts</dt>
        <dd>{preview.impact.artifactCount}</dd>
      </dl>
      <h3>Affected endpoints</h3>
      {preview.impact.endpointIds.length ? (
        <ul>
          {preview.impact.endpointIds.map((id, index) => (
            <li key={`${id}-${index}`}>
              <code>{id}</code>
            </li>
          ))}
        </ul>
      ) : (
        <p>No affected endpoints.</p>
      )}
      <h3>Change counts</h3>
      <ul>
        {classifications.map((classification) => (
          <li key={classification}>
            {classificationLabels[classification]}:{" "}
            {preview.changes[classification]}
          </li>
        ))}
      </ul>
    </>
  );
}

function SyncPanel({
  view,
  projectLoading,
  run,
  cancel,
}: {
  view: SyncView;
  projectLoading: boolean;
  run: (operation: SyncOperation) => void;
  cancel: () => void;
}) {
  const pending = view.state === "pending";
  const message = pending
    ? view.operation === "check"
      ? "Checking the baseline…"
      : "Preparing the preview…"
    : view.state === "notice"
      ? view.message
      : view.state === "preview"
        ? "Preview ready."
        : "";
  return (
    <section aria-labelledby="sync-heading">
      <h2 id="sync-heading">Offline Sync</h2>
      <p>
        Check reads the baseline only. Preview compares it with the candidate.
        Neither action applies changes.
      </p>
      <button
        type="button"
        disabled={pending || projectLoading}
        onClick={() => run("check")}
      >
        Check baseline
      </button>{" "}
      <button
        type="button"
        disabled={pending || projectLoading}
        onClick={() => run("preview")}
      >
        Preview changes
      </button>{" "}
      <button type="button" disabled={!pending} onClick={cancel}>
        Cancel read
      </button>
      <p role="status">{message}</p>
      {view.state === "preview" && <PreviewDetails preview={view.preview} />}
      {view.state === "notice" && view.diagnostics && (
        <DiagnosticList diagnostics={view.diagnostics} />
      )}
    </section>
  );
}

function ProjectApp({ client, initial }: { client: Client; initial: View }) {
  const [view, setView] = useState(initial);
  const [syncView, setSyncView] = useState<SyncView>({ state: "idle" });
  const syncRead = useRef<AbortController | undefined>(undefined);
  const pairing = view.state === "pairing";
  const loading = view.state === "loading";

  async function pair(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (view.state !== "unpaired") return;
    const input = event.currentTarget.querySelector("input");
    if (!input) return;
    const code = input.value.trim();
    input.value = "";
    setView({ state: "pairing" });
    setView(pairingView(await client.pair(code)));
  }

  function sessionEnded() {
    setSyncView({ state: "idle" });
    setView({
      state: "unpaired",
      message: "The session ended. Open a new Studio session to pair again.",
    });
  }

  async function runSync(operation: SyncOperation) {
    if (loading || syncRead.current) return;
    const controller = new AbortController();
    syncRead.current = controller;
    setSyncView({ state: "pending", operation });
    const result = await client[operation](controller.signal);
    if (syncRead.current !== controller) return;
    syncRead.current = undefined;
    if ("error" in result && result.error === "unauthorized") sessionEnded();
    else setSyncView(syncOutcome(result));
  }

  function cancelSync() {
    const controller = syncRead.current;
    if (!controller) return;
    syncRead.current = undefined;
    controller.abort();
    setSyncView({
      state: "notice",
      message: "Read cancelled. The underlying work may still be running.",
    });
  }

  async function refresh() {
    if (loading || syncRead.current) return;
    setView({ state: "loading" });
    const result = await client.refresh();
    if ("error" in result) {
      if (result.error === "unauthorized") {
        sessionEnded();
      } else {
        const message =
          result.error === "busy"
            ? "Studio is busy. Refresh again when the current read finishes."
            : result.error === "deadline"
              ? "The project read timed out. Refresh to try again."
              : result.error === "response-too-large"
                ? "The project response exceeds the display limit."
                : "Could not read the project. Refresh to try again.";
        setView({ state: "failed", message });
      }
    } else if (result.ok) {
      setView({ state: "loaded", project: result.data });
    } else {
      setView({
        state: "failed",
        message: refused[result.reason],
        diagnostics: result.diagnostics,
      });
    }
  }

  return (
    <main>
      <h1>Frontspan Studio</h1>
      <p>
        Read-only demo. This page uses synthetic data and does not connect to a
        project.
      </p>
      {view.state === "unpaired" || pairing ? (
        <section aria-labelledby="pair-heading">
          <h2 id="pair-heading">Pair this tab</h2>
          <p>
            Demo pairing code: <code>{demoCode}</code>
          </p>
          <form
            autoComplete="off"
            onSubmit={(event) => {
              void pair(event);
            }}
          >
            <label htmlFor="pair-code">Pairing code</label>{" "}
            <input
              id="pair-code"
              type="password"
              autoComplete="off"
              spellCheck={false}
              maxLength={32}
              required
              disabled={pairing}
            />{" "}
            <button type="submit" disabled={pairing}>
              Pair
            </button>
          </form>
          <p role="status">
            {pairing
              ? "Pairing…"
              : view.state === "unpaired"
                ? view.message
                : null}
          </p>
        </section>
      ) : (
        <>
          <button
            type="button"
            disabled={loading || syncView.state === "pending"}
            onClick={() => {
              void refresh();
            }}
          >
            Refresh project
          </button>
          <p role="status">
            {loading
              ? "Reading project…"
              : view.state === "ready"
                ? "Paired. Refresh to load the project."
                : view.state === "failed"
                  ? view.message
                  : "Project refreshed."}
          </p>
          {view.state === "loaded" && <ProjectView project={view.project} />}
          {view.state === "failed" && view.diagnostics && (
            <section aria-labelledby="refusal-diagnostics-heading">
              <h2 id="refusal-diagnostics-heading">Redacted diagnostics</h2>
              <DiagnosticList diagnostics={view.diagnostics} />
            </section>
          )}
          <SyncPanel
            view={syncView}
            projectLoading={loading}
            run={(operation) => {
              void runSync(operation);
            }}
            cancel={cancelSync}
          />
        </>
      )}
    </main>
  );
}

export async function mount(code: string | undefined) {
  const root = document.getElementById("studio");
  if (!root) return;
  const client = createProjectClient(
    createProjectStub(undefined, { delayMs: 700 }),
  );
  const initial: View = code
    ? pairingView(await client.pair(code))
    : { state: "unpaired" };
  createRoot(root).render(<ProjectApp client={client} initial={initial} />);
}
