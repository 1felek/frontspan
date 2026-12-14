import { useState, type SubmitEvent } from "react";
import { createRoot } from "react-dom/client";
import type { ConfigFault, Diagnostic, Project } from "../rpc.js";
import { createProjectClient, diagnosticText } from "./project-client.ts";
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

function ProjectApp({ client, initial }: { client: Client; initial: View }) {
  const [view, setView] = useState(initial);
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

  async function refresh() {
    if (loading) return;
    setView({ state: "loading" });
    const result = await client.refresh();
    if ("error" in result) {
      if (result.error === "unauthorized") {
        setView({
          state: "unpaired",
          message:
            "The session ended. Open a new Studio session to pair again.",
        });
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
            disabled={loading}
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
        </>
      )}
    </main>
  );
}

export async function mount(code: string | undefined) {
  const root = document.getElementById("studio");
  if (!root) return;
  const client = createProjectClient(createProjectStub());
  const initial: View = code
    ? pairingView(await client.pair(code))
    : { state: "unpaired" };
  createRoot(root).render(<ProjectApp client={client} initial={initial} />);
}
