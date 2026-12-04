import { compileRequest, only, records } from "./request.js";
import { decodeJson } from "./response.js";

export interface ApiResponse<T> {
  data: T;
}

export interface ApiError {
  status: number | null;
  code: string;
  message: string;
  retryable: boolean;
  fieldErrors?: Record<string, string[]>;
  correlationId?: string;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

type Check<T> = (value: unknown) => value is T;

type PublicDirect<I> = Readonly<{
  access: "public-direct";
  origin: string;
  path: string;
  query?: readonly string[];
  checkInput: Check<I>;
}>;

type JsonOperation<I, T> = PublicDirect<I> &
  Readonly<{
    method: "GET" | "POST";
    success: Readonly<{ kind: "json"; status: 200 | 201; checkData: Check<T> }>;
  }>;

type EmptyOperation<I> = PublicDirect<I> &
  Readonly<{
    method: "POST";
    success: Readonly<{ kind: "empty"; status: 204 }>;
  }>;

const messages = {
  INVALID_INPUT: "The operation or request input is invalid.",
  REQUEST_CANCELLED: "The request was cancelled.",
  TIMEOUT: "The request deadline elapsed.",
  NETWORK_ERROR: "The request could not be completed over the network.",
  HTTP_ERROR: "The upstream returned an unsuccessful status.",
  INVALID_RESPONSE: "The upstream response did not match the operation.",
} as const;

type Code = keyof typeof messages;
type StopCode = "REQUEST_CANCELLED" | "TIMEOUT";

class DirectError extends Error implements ApiError {
  readonly retryable = false;

  constructor(
    readonly code: Code,
    readonly status: number | null,
  ) {
    super(messages[code]);
    this.name = "ApiError";
  }
}

const deadlineMs = 15_000;
const maxResponse = 5 * 1024 * 1024;
const jsonMedia =
  /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/iu;
const aborted = Object.getOwnPropertyDescriptor(
  AbortSignal.prototype,
  "aborted",
)!.get as (this: AbortSignal) => boolean;

function bestEffort(cancel: () => Promise<void>) {
  try {
    void cancel().catch(() => {});
  } catch {
    // Cleanup must never replace the original redacted result or prolong it.
  }
}

function discard(response: Response) {
  if (response.status !== 204 && response.body)
    bestEffort(() => response.body!.cancel());
}

function passes<T>(check: Check<T>, value: unknown): value is T {
  const result: unknown = check(value);
  if (result === true) return true;
  if (typeof result === "object" && result !== null) {
    // Unsupported async validators must not turn a redacted failure into an
    // unhandled rejection. Observe native promises without calling a thenable.
    try {
      Reflect.apply(Promise.prototype.then, result, [undefined, () => {}]);
    } catch {
      // Not a native promise (or an unsupported Promise subclass).
    }
  }
  return false;
}

function readOptions(options: unknown): AbortSignal | undefined {
  if (options === undefined) return undefined;
  const value = records(options);
  only(value, ["signal"]);
  if (!Object.hasOwn(value, "signal")) return undefined;
  const signal = value.signal as AbortSignal;
  aborted.call(signal);
  // Observe a dependent, private signal so a listener on the caller signal
  // cannot suppress cancellation with stopImmediatePropagation().
  return AbortSignal.any([signal]);
}

export function bindDirectOperation<I, T>(
  operation: JsonOperation<I, T>,
  fetchImpl?: typeof globalThis.fetch,
): (input: I, options?: RequestOptions) => Promise<ApiResponse<T>>;
export function bindDirectOperation<I>(
  operation: EmptyOperation<I>,
  fetchImpl?: typeof globalThis.fetch,
): (input: I, options?: RequestOptions) => Promise<void>;
export function bindDirectOperation<I, T>(
  operation: JsonOperation<I, T> | EmptyOperation<I>,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): (input: I, options?: RequestOptions) => Promise<ApiResponse<T> | void> {
  const binding = (() => {
    try {
      const descriptor = records(operation);
      only(descriptor, [
        "access",
        "origin",
        "path",
        "query",
        "method",
        "checkInput",
        "success",
      ]);
      const { access, origin, path, method, success, checkInput } = descriptor;
      if (
        access !== "public-direct" ||
        (method !== "GET" && method !== "POST") ||
        typeof checkInput !== "function" ||
        typeof fetchImpl !== "function"
      )
        throw new DirectError("INVALID_INPUT", null);
      const reply = records(success);
      const { kind, status, checkData } = reply;
      const request = compileRequest(
        origin,
        path,
        Object.hasOwn(descriptor, "query") ? descriptor.query : [],
        method,
      );
      if (kind === "empty" && method === "POST" && status === 204) {
        only(reply, ["kind", "status"]);
        return {
          method,
          request,
          checkInput: checkInput as Check<I>,
          kind,
          status,
        } as const;
      }
      if (
        kind === "json" &&
        (status === 200 || status === 201) &&
        typeof checkData === "function"
      ) {
        only(reply, ["kind", "status", "checkData"]);
        return {
          method,
          request,
          checkInput: checkInput as Check<I>,
          kind,
          status,
          checkData: checkData as Check<T>,
        } as const;
      }
      throw new DirectError("INVALID_INPUT", null);
    } catch {
      throw new DirectError("INVALID_INPUT", null);
    }
  })();

  return async (input, options) => {
    const deadline = performance.now() + deadlineMs;
    let caller: AbortSignal | undefined;
    try {
      caller = readOptions(options);
    } catch {
      throw new DirectError("INVALID_INPUT", null);
    }
    if (caller && aborted.call(caller))
      throw new DirectError("REQUEST_CANCELLED", null);

    const controller = new AbortController();
    let status: number | null = null;
    let stopped: DirectError | undefined;
    let finish!: (error: DirectError) => void;
    let cancelRead: (() => void) | undefined;
    const interruption = new Promise<never>((_, reject) => {
      finish = reject;
    });
    const stop = (code: StopCode) => {
      if (stopped) return stopped;
      stopped = new DirectError(code, status);
      finish(stopped);
      controller.abort();
      cancelRead?.();
      return stopped;
    };
    const onAbort = () => {
      stop(performance.now() >= deadline ? "TIMEOUT" : "REQUEST_CANCELLED");
    };
    const assertRunning = () => {
      if (stopped) throw stopped;
      if (performance.now() >= deadline) throw stop("TIMEOUT");
      if (caller && aborted.call(caller)) throw stop("REQUEST_CANCELLED");
    };
    if (caller)
      EventTarget.prototype.addEventListener.call(caller, "abort", onAbort, {
        once: true,
      });
    const timer = setTimeout(
      () => {
        stop("TIMEOUT");
      },
      Math.max(0, Math.ceil(deadline - performance.now())),
    );

    async function execute(): Promise<ApiResponse<T> | void> {
      let prepared: ReturnType<typeof binding.request>;
      try {
        prepared = binding.request(input, (value) =>
          passes(binding.checkInput, value),
        );
      } catch {
        assertRunning();
        throw new DirectError("INVALID_INPUT", null);
      }
      assertRunning();
      const { url, body } = prepared;
      let response: Response;
      try {
        // A fresh, fixed init per call. No caller options or credentials cross this boundary.
        response = await fetchImpl(url, {
          method: binding.method,
          signal: controller.signal,
          redirect: "error",
          credentials: "omit",
          referrerPolicy: "no-referrer",
          cache: "no-store",
          ...(body === undefined
            ? {}
            : { body, headers: { "content-type": "application/json" } }),
        });
      } catch {
        assertRunning();
        throw new DirectError("NETWORK_ERROR", null);
      }
      if (!stopped) status = response.status || null;
      try {
        assertRunning();
      } catch (error) {
        discard(response);
        throw error;
      }
      if (status !== binding.status) {
        discard(response);
        throw new DirectError(
          status !== null && (status < 200 || status >= 300)
            ? "HTTP_ERROR"
            : "INVALID_RESPONSE",
          status,
        );
      }
      if (binding.kind === "empty") return;

      if (
        !jsonMedia.test(response.headers.get("content-type")?.trim() ?? "") ||
        !response.body
      ) {
        discard(response);
        throw new DirectError("INVALID_RESPONSE", status);
      }
      const reader = response.body.getReader();
      let cancelled = false;
      cancelRead = () => {
        if (cancelled) return;
        cancelled = true;
        bestEffort(() => reader.cancel());
      };
      const decoder = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      });
      const text: string[] = [];
      let size = 0;
      let done = false;
      try {
        for (;;) {
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try {
            chunk = await reader.read();
          } catch {
            assertRunning();
            throw new DirectError("NETWORK_ERROR", status);
          }
          assertRunning();
          if (chunk.done) {
            done = true;
            break;
          }
          size += chunk.value.byteLength;
          if (size > maxResponse)
            throw new DirectError("INVALID_RESPONSE", status);
          try {
            const part = decoder.decode(chunk.value, { stream: true });
            if (part) text.push(part);
          } catch {
            throw new DirectError("INVALID_RESPONSE", status);
          }
        }
        try {
          const data = decodeJson(text.join("") + decoder.decode());
          if (!passes(binding.checkData, data))
            throw new DirectError("INVALID_RESPONSE", status);
          assertRunning();
          return { data };
        } catch {
          assertRunning();
          throw new DirectError("INVALID_RESPONSE", status);
        }
      } finally {
        if (!done) cancelRead();
        cancelRead = undefined;
        reader.releaseLock();
      }
    }
    try {
      return await Promise.race([
        interruption,
        execute().catch((error: unknown) => {
          assertRunning();
          if (error instanceof DirectError) throw error;
          throw new DirectError("INVALID_RESPONSE", status);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (caller)
        EventTarget.prototype.removeEventListener.call(
          caller,
          "abort",
          onAbort,
        );
    }
  };
}
