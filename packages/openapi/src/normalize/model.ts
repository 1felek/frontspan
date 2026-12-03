import type { Json, Pointer } from "../internal/contracts.js";

export type JsonObject = { readonly [key: string]: Json };
export type Location = { documentId: string; pointer: Pointer };
