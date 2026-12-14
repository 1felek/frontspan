import { takeLaunchCode } from "./project-client.ts";

async function start() {
  // Scrub the address before loading UI code or attempting pairing.
  const code = takeLaunchCode(window.location, window.history);
  const { mount } = await import("./project-app.tsx");
  await mount(code);
}

void start().catch(() => {
  const root = document.getElementById("studio");
  if (root) root.textContent = "Could not start the Studio demo.";
});
