import manifest from "../package.json" with { type: "json" };
import { startHttp } from "./http.mjs";
import { loadAssets } from "./packaged-assets.mjs";
import type { StudioReadService } from "./rpc.js";

export type * from "./rpc.js";

export const studioVersion: string = manifest.version;

export async function startStudio(options: {
  service: StudioReadService;
  port?: number;
  signal: AbortSignal;
  launch: (details: {
    origin: string;
    pairingCode: string;
  }) => void | Promise<void>;
}): Promise<{ close(): Promise<void> }> {
  options.signal.throwIfAborted();
  return startHttp(options, await loadAssets());
}
