// JSON requests to a host over the pinned native connection, with the
// server's error format (client_reqs.md §10) turned into ApiError.

import * as Tls from "../../modules/riftview-tls";

export type Connection = {
  address: string;
  port: number;
  /** base64 SHA-256 of the host's certificate public key. */
  pin: string;
};

/** The host answered with a non-2xx status. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    /** Server error code, e.g. "not_found"; null when the body wasn't JSON. */
    readonly code: string | null,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Couldn't reach the host, or its certificate didn't match the pin. */
export class ConnectionError extends Error {
  constructor(
    message: string,
    readonly pinMismatch: boolean,
  ) {
    super(message);
    this.name = "ConnectionError";
  }
}

export const baseUrl = (c: Pick<Connection, "address" | "port">) => {
  // Bracket IPv6 literals.
  const host = c.address.includes(":") ? `[${c.address}]` : c.address;
  return `https://${host}:${c.port}`;
};

/** The request was cancelled through its AbortSignal (e.g. the user left the screen). */
export class AbortedError extends Error {
  constructor() {
    super("Cancelled.");
    this.name = "AbortedError";
  }
}

export const isAborted = (e: unknown): e is AbortedError => e instanceof AbortedError;

/** Maps a native-module failure to AbortedError, ConnectionError, or passes it on. */
export function toConnectionError(e: unknown): Error {
  const code = (e as { code?: string } | null)?.code;
  if (code === Tls.TlsErrorCode.Cancelled) return new AbortedError();
  if (code === Tls.TlsErrorCode.PinMismatch) {
    return new ConnectionError("This host's identity changed since you paired. Pair with it again if you trust it.", true);
  }
  if (code === Tls.TlsErrorCode.File) return e as Error;
  return new ConnectionError("Couldn't reach the host. Check the address and that RiftView is running.", false);
}

/**
 * Runs a native call that takes a requestId, cancelling it if `signal` aborts.
 * Maps native errors with toConnectionError.
 */
export async function withAbort<T>(signal: AbortSignal | undefined, run: (requestId: string) => Promise<T>): Promise<T> {
  if (signal?.aborted) throw new AbortedError();
  const requestId = Tls.newRequestId();
  const onAbort = () => Tls.cancel(requestId);
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await run(requestId);
  } catch (e) {
    // Only native-module failures carry an ERR_ code; pass anything else on.
    const code = (e as { code?: unknown } | null)?.code;
    throw typeof code === "string" && code.startsWith("ERR_") ? toConnectionError(e) : e;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/** Parses a response body as JSON, or undefined (plain-text errors, §10). */
export function parseBody(body: string): unknown {
  if (!body) return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/** Throws ApiError for a non-2xx response, using the server's error format. */
export function throwIfError(res: { status: number; body: string }, parsed = parseBody(res.body)): void {
  if (res.status >= 200 && res.status < 300) return;
  const err = (parsed as { error?: { code?: string; message?: string } } | undefined)?.error;
  throw new ApiError(res.status, err?.code ?? null, err?.message ?? (res.body || `HTTP ${res.status}`));
}

/** Probe the host's certificate before pairing (accepts any certificate). */
export async function probePin(address: string, port: number): Promise<string> {
  try {
    return await Tls.probePin(address, port);
  } catch (e) {
    throw toConnectionError(e);
  }
}

export type Method = "GET" | "POST" | "PUT" | "DELETE";

export type RequestOpts = {
  body?: unknown;
  token?: string;
  /** Abort to cancel the request; the host stops its work too (§9). */
  signal?: AbortSignal;
  /** How long to wait for the response. Default 30 s; long for /hash and upload complete. */
  timeoutMs?: number;
};

export async function requestJson<T>(
  conn: Connection,
  method: Method,
  path: string,
  opts: RequestOpts = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;

  const res = await withAbort(opts.signal, (requestId) =>
    Tls.request({
      requestId,
      method,
      url: baseUrl(conn) + path,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      pin: conn.pin,
      timeoutMs: opts.timeoutMs,
    }),
  );

  const parsed = parseBody(res.body);
  throwIfError(res, parsed);
  return { status: res.status, data: parsed as T };
}
