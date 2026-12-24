import { loadConfig as loadAuthoredConfig } from "./core/load-config.js";

export { loadEffectiveConfig } from "./core/load-config.js";

// Admit only the pilot's authored mode on the same view Sync will replay.
// This does not establish baseline custody or replace Sync's selection checks.
export async function loadConfig(root) {
  const authored = await loadAuthoredConfig(root);
  if (!authored.ok) return authored;
  const { endpoints } = authored.config;
  if (
    endpoints.length !== 1 ||
    endpoints[0].value.execution.mode !== "types-only"
  )
    return { ok: false };
  return authored;
}
