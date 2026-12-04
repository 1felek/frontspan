import { afterEach, describe, expect, it, vi } from "vitest";
import { bindDirectOperation, type ApiError } from "../src/index.js";

const origin = "https://api.example.test";
const checkAny = (value: unknown): value is unknown => {
  void value;
  return true;
};
const checkString = (value: unknown): value is string =>
  typeof value === "string";
const jsonReply = {
  kind: "json",
  status: 200,
  checkData: checkString,
} as const;
const direct = {
  access: "public-direct",
  origin,
  path: "/records",
  method: "GET",
  checkInput: checkAny,
  success: jsonReply,
} as const;
const jsonHeaders = { "content-type": 'Application/JSON ; Charset = "UTF-8"' };

function json(body: string, status = 200) {
  return new Response(body, { status, headers: jsonHeaders });
}

function observed(code: string, status: number | null): Partial<ApiError> {
  return { code, status, retryable: false };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((ok) => {
    resolve = ok;
  });
  return { promise, resolve };
}

afterEach(() => vi.useRealTimers());

describe("shared direct Fetch", () => {
  it("serializes a whole segment and declared form scalars in stable order with fixed init", async () => {
    const keys = ["z", "flag", "filter", "absent"];
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => json('"approved"'));
    const check = vi.fn(checkAny);
    const descriptor = {
      ...direct,
      path: "/records/{id}",
      query: keys,
      checkInput: (value: unknown): value is unknown => check(value),
    };
    const get = bindDirectOperation(descriptor, fetcher);
    keys.push("injected");
    descriptor.path = "/later";
    const input = {
      path: { id: "é #?" },
      query: { z: null, filter: "a+b c", flag: false },
    };
    await expect(get(input)).resolves.toEqual({ data: "approved" });
    expect(check).toHaveBeenCalledExactlyOnceWith(input);
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      `${origin}/records/%C3%A9%20%23%3F?filter=a%2Bb+c&flag=false&z=null`,
      {
        method: "GET",
        signal: expect.any(AbortSignal),
        redirect: "error",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        cache: "no-store",
      },
    );
    await expect(
      get({ ...input, query: { z: null, injected: true } }),
    ).rejects.toMatchObject(observed("INVALID_INPUT", null));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("sends only plain JSON with the fixed content type and preserves explicit null and negative zero", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(json('"created"', 201));
    const check = vi.fn(checkAny);
    const post = bindDirectOperation(
      {
        ...direct,
        method: "POST",
        checkInput: (value: unknown): value is unknown => check(value),
        success: { ...jsonReply, status: 201 },
      },
      fetcher,
    );
    const input = {
      body: { count: -0, label: null, nested: [true, { name: "é" }] },
    };
    await expect(post(input)).resolves.toEqual({ data: "created" });
    expect(check).toHaveBeenCalledExactlyOnceWith(input);
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(`${origin}/records`, {
      method: "POST",
      signal: expect.any(AbortSignal),
      redirect: "error",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: '{"count":-0,"label":null,"nested":[true,{"name":"é"}]}',
    });
    await expect(post({})).rejects.toMatchObject(
      observed("INVALID_INPUT", null),
    );
  });

  it("resolves POST 204 as void without accessing the body, headers or a JSON parser", async () => {
    const response = new Response(null, { status: 204 });
    const unread = vi.fn(() => {
      throw new Error("A body read is not allowed");
    });
    Object.defineProperties(response, {
      body: { get: unread },
      headers: { get: unread },
      json: { value: unread },
    });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response);
    const post = bindDirectOperation(
      { ...direct, method: "POST", success: { kind: "empty", status: 204 } },
      fetcher,
    );
    await expect(post({ body: null })).resolves.toBeUndefined();
    expect(unread).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    { origin: "http://api.example.test" },
    { origin: "https://user:secret@api.example.test" },
    { origin: "https://api.example.test/x" },
    { origin: "https://api.example.test?" },
    { origin: "https://127.1" },
    { path: "//another.test" },
    { path: "/records/{id}{other}" },
    { path: "/{id}/{id}" },
    { path: "/a/../b" },
    { path: "/%2e" },
    { path: "/a/" },
    { access: "proxy" },
    { method: "PUT" },
    { headers: {} },
    { credentials: "include" },
    { query: ["duplicate", "duplicate"] },
    { query: ["__proto__"] },
    { query: undefined },
    { checkInput: undefined },
    { success: { kind: "json", status: 200 } },
    { success: { ...jsonReply, status: 204 } },
    { success: { kind: "empty", status: 204 } },
    { success: { ...jsonReply, mapping: "unsupported" } },
  ])(
    "rejects unsafe or unsupported descriptor %j synchronously",
    (override) => {
      const fetcher = vi.fn<typeof fetch>();
      expect(() =>
        bindDirectOperation(
          { ...direct, ...override } as typeof direct,
          fetcher,
        ),
      ).toThrow(expect.objectContaining(observed("INVALID_INPUT", null)));
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it.each([
    ".",
    "..",
    "a/b",
    "a\\b",
    "%2F",
    "",
    "\u0000",
    "\ud800",
    null,
    [],
    {},
  ])("rejects invalid path value %j before calling Fetch", async (id) => {
    const fetcher = vi.fn<typeof fetch>();
    const get = bindDirectOperation({ ...direct, path: "/{id}" }, fetcher);
    await expect(get({ path: { id } })).rejects.toMatchObject(
      observed("INVALID_INPUT", null),
    );
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects unsupported groups, names, values and RequestInit overrides without dispatch", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const get = bindDirectOperation(
      { ...direct, query: ["declared"] },
      fetcher,
    );
    for (const input of [
      { headers: {} },
      { body: null },
      { path: { extra: "hi" } },
      { query: { extra: "x" } },
      { query: { declared: [] } },
      { query: { declared: undefined } },
      { query: { declared: Infinity } },
    ])
      await expect(get(input)).rejects.toMatchObject(
        observed("INVALID_INPUT", null),
      );
    for (const options of [
      { cache: "force-cache" },
      { redirect: "follow" },
      { referrerPolicy: "unsafe-url" },
      { signal: {} },
      { signal: undefined },
      null,
    ])
      await expect(get({}, options as never)).rejects.toMatchObject(
        observed("INVALID_INPUT", null),
      );
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects non-JSON without executing getters or toJSON", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const post = bindDirectOperation({ ...direct, method: "POST" }, fetcher);
    const getter = vi.fn(() => "opaque");
    const toJSON = vi.fn(() => "opaque");
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const linked = Object.defineProperty({}, "token", {
      enumerable: true,
      get: getter,
    });
    const hidden = Object.defineProperty({}, "token", { value: "opaque" });
    const sparse = new Array(2);
    for (const body of [
      undefined,
      NaN,
      1n,
      cycle,
      linked,
      hidden,
      sparse,
      { item: undefined },
      { toJSON },
      { [Symbol("secret")]: 1 },
      new Date(),
    ])
      await expect(post({ body })).rejects.toMatchObject(
        observed("INVALID_INPUT", null),
      );
    expect(getter).not.toHaveBeenCalled();
    expect(toJSON).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("accepts exactly 8 KiB of encoded URL and 1 MiB of JSON request bytes", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => json('"ok"'));
    const get = bindDirectOperation({ ...direct, path: "/{id}" }, fetcher);
    const suffix = 8192 - origin.length - 1 - 6;
    await expect(
      get({ path: { id: `é${"x".repeat(suffix)}` } }),
    ).resolves.toEqual({ data: "ok" });
    expect(String(fetcher.mock.calls[0][0])).toHaveLength(8192);
    await expect(
      get({ path: { id: `é${"x".repeat(suffix + 1)}` } }),
    ).rejects.toMatchObject(observed("INVALID_INPUT", null));
    const post = bindDirectOperation({ ...direct, method: "POST" }, fetcher);
    const value = "é".repeat((1024 * 1024 - 2) / 2);
    await expect(post({ body: value })).resolves.toEqual({ data: "ok" });
    expect(
      new TextEncoder().encode(fetcher.mock.calls[1][1]?.body as string),
    ).toHaveLength(1024 * 1024);
    await expect(post({ body: value + "a" })).rejects.toMatchObject(
      observed("INVALID_INPUT", null),
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("bounds delivered bytes independently of content length and never awaits cancel cleanup", async () => {
    const limit = 5 * 1024 * 1024;
    const payload = new TextEncoder().encode(
      `"${"é".repeat((limit - 2) / 2)}"`,
    );
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(new TextDecoder().decode(payload)));
    const cancelled = vi.fn(() => new Promise<void>(() => {}));
    const body = new ReadableStream({
      start(c) {
        c.enqueue(payload);
        c.enqueue(Uint8Array.of(32));
      },
      cancel: cancelled,
    });
    fetcher.mockResolvedValueOnce(
      new Response(body, {
        headers: { ...jsonHeaders, "content-length": "1" },
      }),
    );
    const get = bindDirectOperation(direct, fetcher);
    await expect(get({})).resolves.toMatchObject({ data: expect.any(String) });
    await expect(get({})).rejects.toMatchObject(
      observed("INVALID_RESPONSE", 200),
    );
    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it.each([
    [200, "text/plain", '"valid"'],
    [200, "application/json; charset=latin-1", '"valid"'],
    [200, "application/json, application/json", '"valid"'],
    [200, "application/json", '{"broken":'],
    [200, "application/json", "123"],
    [201, "application/json", '"unexpected"'],
    [204, "application/json", null],
    [200, "application/json", Uint8Array.of(34, 0xc3, 34)],
  ] as const)(
    "rejects unexpected status, type, UTF-8 or payload (%d %s)",
    async (status, contentType, body) => {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(body, {
          status,
          headers: { "content-type": contentType },
        }),
      );
      await expect(
        bindDirectOperation(direct, fetcher)({}),
      ).rejects.toMatchObject(observed("INVALID_RESPONSE", status));
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );

  it("rejects any rounded, overflowed or underflowed response number before checking data", async () => {
    const seen = vi.fn(checkAny);
    const checkData = (value: unknown): value is unknown => seen(value);
    const payload = [
      "1e400",
      "1e-400",
      "9007199254740993",
      "0.10000000000000001",
    ];
    for (const token of payload) {
      const get = bindDirectOperation(
        { ...direct, success: { ...jsonReply, checkData } },
        async () => json(`{"nested":[${token}]}`),
      );
      await expect(get({})).rejects.toMatchObject(
        observed("INVALID_RESPONSE", 200),
      );
    }
    expect(seen).not.toHaveBeenCalled();
  });

  it("accepts equivalent decimal forms and does not inspect numbers inside strings", async () => {
    const get = bindDirectOperation(
      { ...direct, success: { ...jsonReply, checkData: checkAny } },
      async () =>
        json(
          String.raw`{"decimals":[1.0e-1,-0.000e+2,1.25e2],"label":"\"1e400 and 0.10000000000000001"}`,
        ),
    );
    await expect(get({})).resolves.toEqual({
      data: {
        decimals: [0.1, -0, 125],
        label: '"1e400 and 0.10000000000000001',
      },
    });
  });

  it("decodes a UTF-8 scalar split across stream chunks", async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.of(34, 0xc3));
        controller.enqueue(Uint8Array.of(0xa9, 34));
        controller.close();
      },
    });
    const get = bindDirectOperation(
      direct,
      async () => new Response(body, { headers: jsonHeaders }),
    );
    await expect(get({})).resolves.toEqual({ data: "é" });
  });

  it("does not read non-2xx bodies, follow redirects, retry, or reflect upstream detail", async () => {
    const response = json('"opaque body"', 503);
    const getReader = vi.spyOn(response.body!, "getReader");
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response)
      .mockRejectedValueOnce(new Error("opaque redirect and credentials"));
    const get = bindDirectOperation(direct, fetcher);
    for (const [code, status] of [
      ["HTTP_ERROR", 503],
      ["NETWORK_ERROR", null],
    ] as const) {
      const error: unknown = await get({}).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject(observed(code, status));
      expect(String(error)).not.toContain("opaque");
      expect(error).not.toHaveProperty("cause");
      expect(error).not.toHaveProperty("fieldErrors");
      expect(error).not.toHaveProperty("correlationId");
    }
    expect(getReader).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("fails closed and redacts thrown, false and non-boolean check results", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => json('"ok"'));
    const rejects = (value: unknown): value is never => {
      void value;
      return false;
    };
    const throws = (value: unknown): value is never => {
      void value;
      throw new Error("opaque validator");
    };
    const nonBoolean = (() =>
      Promise.resolve(true)) as unknown as typeof rejects;
    const rejectedPromise = (() =>
      Promise.reject(
        new Error("opaque async validator"),
      )) as unknown as typeof rejects;
    for (const check of [rejects, throws, nonBoolean, rejectedPromise]) {
      const useInput = bindDirectOperation(
        { ...direct, checkInput: check },
        fetcher,
      );
      await expect(useInput({} as never)).rejects.toMatchObject(
        observed("INVALID_INPUT", null),
      );
      expect(fetcher).not.toHaveBeenCalled();
    }
    for (const checkData of [rejects, throws, nonBoolean, rejectedPromise]) {
      const error: unknown = await bindDirectOperation(
        { ...direct, success: { ...jsonReply, checkData } },
        fetcher,
      )({}).catch((reason: unknown) => reason);
      expect(error).toMatchObject(observed("INVALID_RESPONSE", 200));
      expect(String(error)).not.toContain("opaque");
      expect(error).not.toHaveProperty("cause");
    }
  });

  it("honors pre-abort and cancels pending Fetch even if the implementation ignores its signal", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const get = bindDirectOperation(direct, fetcher);
    await expect(
      get({}, { signal: AbortSignal.abort("opaque reason") }),
    ).rejects.toMatchObject(observed("REQUEST_CANCELLED", null));
    expect(fetcher).not.toHaveBeenCalled();
    const pending = deferred<Response>();
    fetcher.mockReturnValue(pending.promise);
    const caller = new AbortController();
    const result = get({}, { signal: caller.signal });
    caller.signal.addEventListener(
      "abort",
      (event) => event.stopImmediatePropagation(),
      { capture: true },
    );
    caller.abort("opaque reason");
    await expect(result).rejects.toMatchObject(
      observed("REQUEST_CANCELLED", null),
    );
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
    const lateCancel = vi.fn();
    pending.resolve(
      new Response(new ReadableStream({ cancel: lateCancel }), {
        headers: jsonHeaders,
      }),
    );
    await Promise.resolve();
    expect(lateCancel).toHaveBeenCalledTimes(1);
  });

  it("times out a pending Fetch at 15 seconds with no HTTP status", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockReturnValue(new Promise(() => {}));
    const result = bindDirectOperation(direct, fetcher)({});
    const rejected = expect(result).rejects.toMatchObject(
      observed("TIMEOUT", null),
    );
    await vi.advanceTimersByTimeAsync(14_999);
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("classifies an abort after the monotonic deadline as timeout before the timer runs", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const caller = new AbortController();
      const fetcher = vi
        .fn<typeof fetch>()
        .mockReturnValue(new Promise(() => {}));
      const result = bindDirectOperation(direct, fetcher)(
        {},
        { signal: caller.signal },
      );
      const rejected = expect(result).rejects.toMatchObject(
        observed("TIMEOUT", null),
      );
      clock.mockReturnValue(15_001);
      caller.abort();
      await rejected;
      expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(["REQUEST_CANCELLED", "TIMEOUT"] as const)(
    "preserves %s and status during a stalled body read",
    async (code) => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "performance"],
      });
      const cancel = vi.fn(() => new Promise<void>(() => {}));
      const caller = new AbortController();
      const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10_000));
        return new Response(new ReadableStream({ cancel }), {
          headers: jsonHeaders,
        });
      });
      const result = bindDirectOperation(direct, fetcher)(
        {},
        { signal: caller.signal },
      );
      const rejected = expect(result).rejects.toMatchObject(
        observed(code, 200),
      );
      await vi.advanceTimersByTimeAsync(14_999);
      expect(cancel).not.toHaveBeenCalled();
      if (code === "REQUEST_CANCELLED") caller.abort();
      else await vi.advanceTimersByTimeAsync(1);
      await rejected;
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
