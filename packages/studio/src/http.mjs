import { Buffer } from "node:buffer";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import { TextDecoder } from "node:util";
import { isMainThread } from "node:worker_threads";
import { encodeReadResult } from "./wire.mjs";

const host = "127.0.0.1";
const maxBody = 1024;
const maxHeaders = 8192;
const maxSockets = 16;
const ioMs = 5000;
const readMs = 15000;
const pairMs = 60000;
const idleMs = 30 * 60 * 1000;
const sessionMs = 8 * 60 * 60 * 1000;
const attempts = 5;
const csp =
  "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'";
const routes = new Map([
  ["/api/v1/pair", ["POST", "pair"]],
  ["/api/v1/project", ["GET", "project"]],
  ["/api/v1/check", ["POST", "check"]],
  ["/api/v1/sync/preview", ["POST", "preview"]],
]);
const statuses = {
  "invalid-request": 400,
  unauthorized: 401,
  forbidden: 403,
  "not-found": 404,
  "method-not-allowed": 405,
  "too-large": 413,
  "response-too-large": 422,
  busy: 429,
  deadline: 504,
  internal: 500,
};
const jsonType =
  /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i;
const emptyJson = /^[\t\n\r ]*\{[\t\n\r ]*\}[\t\n\r ]*$/;
const jsonString = String.raw`"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"`;
const ws = "[\\t\\n\\r ]*";
const pairJson = new RegExp(
  `^${ws}\\{${ws}(${jsonString})${ws}:${ws}(${jsonString})${ws}\\}${ws}$`,
);
const digest = (value) => createHash("sha256").update(value).digest();
const readSlot = Symbol.for("frontspan.studio.read-active");
// Separate imports/installations on the CLI's main thread must share the same slot.

function send(res, status, body, type, cache = "no-store") {
  if (
    res.destroyed ||
    res.headersSent ||
    res.writableEnded ||
    res.socket?.destroyed ||
    !res.socket?.writable
  )
    return;
  const socket = res.socket;
  const timer = setTimeout(() => socket.destroy(), ioMs).unref();
  res.once("close", () => clearTimeout(timer));
  res.once("finish", () => clearTimeout(timer));
  res.writeHead(status, {
    "Content-Type": type,
    "Content-Length": Buffer.byteLength(body),
    Connection: "close",
    "Cache-Control": cache,
    "Content-Security-Policy": csp,
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function json(res, status, body) {
  send(res, status, body, "application/json; charset=utf-8");
}

function result(res, status, value) {
  json(res, status, JSON.stringify({ schemaVersion: 1, result: value }));
}

function refuse(res, error) {
  result(res, statuses[error], { error });
}

function receive(req, res) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    const until = performance.now() + ioMs;
    const timer = setTimeout(() => finish("deadline"), ioMs).unref();
    const onClose = () => finish();
    function finish(error, body) {
      clearTimeout(timer);
      req.off("data", onData).off("end", onEnd).pause();
      res.off("close", onClose);
      if (error) refuse(res, error);
      resolve(body);
    }
    function onData(chunk) {
      if (performance.now() >= until) return finish("deadline");
      size += chunk.length;
      if (size > maxBody) return finish("too-large");
      chunks.push(chunk);
    }
    function onEnd() {
      if (performance.now() >= until) return finish("deadline");
      if (!req.complete || req.rawTrailers.length)
        return finish("invalid-request");
      let body;
      try {
        body = new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(Buffer.concat(chunks, size));
      } catch {
        return finish("invalid-request");
      }
      finish(undefined, body);
    }
    req.on("data", onData).once("end", onEnd);
    res.once("close", onClose);
  });
}

function deliverRead(service, role, res, shutdown) {
  const controller = new globalThis.AbortController();
  const until = performance.now() + readMs;
  const abort = () => controller.abort();
  const deadline = () => {
    if (controller.signal.aborted) return;
    abort();
    refuse(res, "deadline");
  };
  const timer = setTimeout(deadline, readMs).unref();
  const admitted = () => {
    if (
      res.destroyed ||
      res.socket?.destroyed ||
      !res.socket?.writable ||
      shutdown.aborted
    )
      abort();
    if (performance.now() >= until) deadline();
    return !controller.signal.aborted;
  };
  shutdown.addEventListener("abort", abort, { once: true });
  res.once("close", abort);
  process[readSlot] = true;
  // A timeout or disconnect affects delivery, not the occupancy of the service slot.
  void (async () => {
    try {
      const reply = await service[role]({ signal: controller.signal });
      if (!admitted()) return;
      const encoded = encodeReadResult(role, reply);
      if (!admitted()) return;
      if (encoded === undefined) refuse(res, "response-too-large");
      else json(res, encoded.status, encoded.body);
    } catch {
      if (admitted()) refuse(res, "internal");
    } finally {
      clearTimeout(timer);
      shutdown.removeEventListener("abort", abort);
      res.off("close", abort);
      delete process[readSlot];
    }
  })();
}

export async function startHttp({ service, port = 0, signal, launch }, assets) {
  signal.throwIfAborted();
  if (!isMainThread) throw new Error("Studio requires the Node main thread");
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error("Invalid Studio port");
  const shutdown = new globalThis.AbortController();
  let expectedHost;
  let origin;
  let bootstrap;
  let failures = 0;
  let session;
  const headerTimers = new Map();
  const seen = new WeakSet();
  const sockets = new Set();

  function authorize(value, now) {
    if (session && (now >= session.expires || now >= session.idle))
      session = undefined;
    return (
      session &&
      typeof value === "string" &&
      /^Bearer [a-f0-9]{64}$/.test(value) &&
      timingSafeEqual(session.digest, digest(value.slice(7)))
    );
  }

  async function handle(req, res) {
    const { socket, url, method, headersDistinct: headers } = req;
    if (seen.has(socket)) return socket.destroy();
    seen.add(socket);
    const header = headerTimers.get(socket);
    clearTimeout(header?.timer);
    headerTimers.delete(socket);
    if (!header || performance.now() >= header.until || shutdown.signal.aborted)
      return socket.destroy();
    // Duplicate security/framing headers must not be silently collapsed by Node.
    const unique = [
      "host",
      "origin",
      "sec-fetch-site",
      "x-frontspan-rpc",
      "authorization",
      "content-length",
      "transfer-encoding",
      "content-type",
      "content-encoding",
    ];
    if (unique.some((key) => headers[key]?.length > 1))
      return refuse(res, "invalid-request");
    const [requestOrigin] = headers.origin ?? [];
    const [site] = headers["sec-fetch-site"] ?? [];
    if (
      socket.remoteAddress !== host ||
      socket.localAddress !== host ||
      headers.host?.[0] !== expectedHost ||
      (requestOrigin !== undefined && requestOrigin !== origin) ||
      (method === "POST" && requestOrigin !== origin) ||
      (site !== undefined && site !== "same-origin" && site !== "none")
    )
      return refuse(res, "forbidden");
    if (!url?.startsWith("/") || url.startsWith("//") || /[?#]/.test(url))
      return refuse(res, "invalid-request");

    const route = routes.get(url);
    const length = headers["content-length"]?.[0];
    const transfer = headers["transfer-encoding"]?.[0];
    const bodyless =
      (length === undefined || length === "0") && transfer === undefined;
    if (!route) {
      const asset = assets.get(url);
      if (!asset) return refuse(res, "not-found");
      if (method !== "GET") return refuse(res, "method-not-allowed");
      if (!bodyless) return refuse(res, "invalid-request");
      return send(
        res,
        200,
        asset.bytes,
        asset.type,
        url === "/" ? "no-store" : "private, max-age=31536000, immutable",
      );
    }
    const [expectedMethod, role] = route;
    if (method !== expectedMethod) {
      res.setHeader("Allow", expectedMethod);
      return refuse(res, "method-not-allowed");
    }
    const authorization = headers.authorization?.[0];
    if (
      headers["x-frontspan-rpc"]?.[0] !== "1" ||
      (role !== "pair" && !authorize(authorization, performance.now()))
    )
      return refuse(res, "unauthorized");
    if (method === "GET") {
      if (!bodyless) return refuse(res, "invalid-request");
    } else {
      if (
        !jsonType.test(headers["content-type"]?.[0] ?? "") ||
        headers["content-encoding"] ||
        (transfer !== undefined && transfer.toLowerCase() !== "chunked")
      )
        return refuse(res, "invalid-request");
      if (length !== undefined && Number(length) > maxBody)
        return refuse(res, "too-large");
      if (bodyless) return refuse(res, "invalid-request");
      const body = await receive(req, res);
      if (body === undefined || shutdown.signal.aborted || res.destroyed)
        return;
      if (role === "pair") {
        const fields = pairJson.exec(body);
        if (!fields || JSON.parse(fields[1]) !== "code")
          return refuse(res, "invalid-request");
        const code = JSON.parse(fields[2]);
        const now = performance.now();
        if (!bootstrap || now >= bootstrap.expires || failures >= attempts) {
          bootstrap = undefined;
          return refuse(res, "unauthorized");
        }
        if (
          !/^[a-f0-9]{32}$/.test(code) ||
          !timingSafeEqual(bootstrap.digest, digest(code))
        ) {
          if (++failures >= attempts) bootstrap = undefined;
          return refuse(res, "unauthorized");
        }
        bootstrap = undefined;
        const token = randomBytes(32).toString("hex");
        session = {
          digest: digest(token),
          expires: now + sessionMs,
          idle: now + idleMs,
        };
        return result(res, 200, { token });
      }
      if (!emptyJson.test(body)) return refuse(res, "invalid-request");
    }
    const now = performance.now();
    if (!authorize(authorization, now)) return refuse(res, "unauthorized");
    if (process[readSlot]) return refuse(res, "busy");
    session.idle = now + idleMs;
    deliverRead(service, role, res, shutdown.signal);
  }

  const server = createServer({ maxHeaderSize: maxHeaders }, (req, res) => {
    req.on("error", () => res.destroy());
    void handle(req, res).catch(() => refuse(res, "internal"));
  });
  server.maxConnections = maxSockets;
  // Reject excess headers by size, not by silently dropping the last fields.
  server.maxHeadersCount = 0;
  server.on("connection", (socket) => {
    sockets.add(socket);
    headerTimers.set(socket, {
      until: performance.now() + ioMs,
      timer: setTimeout(() => socket.destroy(), ioMs).unref(),
    });
    socket.once("close", () => {
      clearTimeout(headerTimers.get(socket)?.timer);
      headerTimers.delete(socket);
      sockets.delete(socket);
    });
  });
  server.on("clientError", (_error, socket) => socket.destroy());
  server.on("checkContinue", (_req, res) => res.destroy());
  server.on("checkExpectation", (_req, res) => res.destroy());
  server.on("upgrade", (_req, socket) => socket.destroy());
  server.on("connect", (_req, socket) => socket.destroy());

  let closed;
  function close() {
    if (closed) return closed;
    closed = new Promise((resolve) => {
      signal.removeEventListener("abort", onAbort);
      bootstrap = session = undefined;
      server.close(() => resolve());
      for (const socket of sockets) socket.destroy();
    });
    shutdown.abort();
    return closed;
  }
  function onAbort() {
    void close();
  }

  try {
    // Observe abort after bind as well as while awaiting the CLI launch callback.
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host, port, backlog: maxSockets }, () => {
        server.off("error", reject);
        resolve();
      });
    });
    signal.throwIfAborted();
    signal.addEventListener("abort", onAbort, { once: true });
    expectedHost = `${host}:${server.address().port}`;
    origin = `http://${expectedHost}`;
    const pairingCode = randomBytes(16).toString("hex");
    bootstrap = {
      digest: digest(pairingCode),
      expires: performance.now() + pairMs,
    };
    let interrupt;
    try {
      await Promise.race([
        new Promise((_, reject) => {
          interrupt = () => reject(signal.reason);
          signal.addEventListener("abort", interrupt, { once: true });
        }),
        Promise.resolve().then(() => {
          signal.throwIfAborted();
          return launch({ origin, pairingCode });
        }),
      ]);
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener("abort", interrupt);
    }
    return { close };
  } catch (error) {
    await close();
    throw error;
  }
}
