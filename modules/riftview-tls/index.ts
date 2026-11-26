// HTTPS to a RiftView host with a self-signed certificate (mobile_app_reqs.md §4).
// Stock fetch rejects self-signed certificates, so this goes through native code:
//  - probePin: connect accepting ANY certificate and report its key hash.
//    Used once, before pairing. Nothing is trusted yet; the pairing proofs
//    are what detect a man in the middle.
//  - request / download / uploadChunk: accept the certificate ONLY if its key
//    hash equals `pin`. No system-trust fallback.
//  - hashFile: SHA-256 of a local file, read natively in slices.
//  - cancel: stop any of the above by its requestId (the host then stops too).
//  - openSocket / socketSend / socketClose: a pinned WebSocket (live folder
//    updates, GET /api/events). JS WebSocket can't pin or set headers.
//
// Large files never pass through JS: downloads stream to disk and upload
// chunks are read and hashed natively.
//
// Requires a development build (not available in Expo Go).

import { requireNativeModule, type EventSubscription } from "expo-modules-core";

export type NativeResponse = {
  status: number;
  /** Header names are lower-cased. */
  headers: Record<string, string>;
  /** Response text. For downloads, only the (error) body of non-200/206 responses. */
  body: string;
  /** Downloads: bytes written to the file by this request. */
  bytesWritten: number;
  /** Downloads: the connection ended before the body did. Resume from the file's size. */
  incomplete: boolean;
};

export type ProgressEvent = {
  requestId: string;
  bytes: number;
  /** -1 when unknown. */
  total: number;
};

export type SocketMessageEvent = { socketId: string; text: string };

export type SocketCloseEvent = {
  socketId: string;
  /** WebSocket close code; 1006 when the connection dropped or the upgrade was refused. */
  code: number;
  reason: string;
  /** HTTP status of a refused upgrade (e.g. 401, 403); 0 if no response, 101 after opening. */
  status: number;
  pinMismatch: boolean;
  /** Platform error text, "" for a clean close. */
  error: string;
};

type RiftviewTlsNative = {
  probePin(host: string, port: number, timeoutMs: number): Promise<string>;
  request(
    requestId: string,
    method: string,
    url: string,
    headers: Record<string, string>,
    body: string | null,
    pin: string,
    timeoutMs: number,
  ): Promise<NativeResponse>;
  download(
    requestId: string,
    url: string,
    headers: Record<string, string>,
    pin: string,
    destPath: string,
    timeoutMs: number,
  ): Promise<NativeResponse>;
  uploadChunk(
    requestId: string,
    url: string,
    headers: Record<string, string>,
    pin: string,
    filePath: string,
    offset: number,
    length: number,
    timeoutMs: number,
  ): Promise<NativeResponse>;
  hashFile(requestId: string, path: string): Promise<{ sha256: string; size: number }>;
  cancel(requestId: string): void;
  openSocket(socketId: string, url: string, headers: Record<string, string>, pin: string): void;
  socketSend(socketId: string, text: string): void;
  socketClose(socketId: string): void;
  addListener(event: "onTransferProgress", listener: (e: ProgressEvent) => void): EventSubscription;
  addListener(event: "onSocketOpen", listener: (e: { socketId: string }) => void): EventSubscription;
  addListener(event: "onSocketMessage", listener: (e: SocketMessageEvent) => void): EventSubscription;
  addListener(event: "onSocketClose", listener: (e: SocketCloseEvent) => void): EventSubscription;
};

const Native = requireNativeModule<RiftviewTlsNative>("RiftviewTls");

/** Error codes thrown by the native side (`error.code`). */
export const TlsErrorCode = {
  /** The certificate's key hash didn't match the pin: "host identity changed". */
  PinMismatch: "ERR_PIN_MISMATCH",
  /** Couldn't reach the host (offline, wrong address, timeout, TLS failure). */
  RequestFailed: "ERR_REQUEST_FAILED",
  /** Stopped by cancel(requestId). */
  Cancelled: "ERR_CANCELLED",
  /** Reading or writing a local file failed. */
  File: "ERR_FILE",
} as const;

let nextId = 0;
/** A unique id to pass as `requestId`, so the request can be cancelled. */
export function newRequestId(): string {
  nextId += 1;
  return `req_${Date.now().toString(36)}_${nextId}`;
}

/** Returns the base64 SHA-256 of the presented certificate's SubjectPublicKeyInfo. */
export function probePin(host: string, port: number, timeoutMs = 10_000): Promise<string> {
  return Native.probePin(host, port, timeoutMs);
}

type PinnedOpts = {
  /** For cancel(); a fresh one is made if left out. */
  requestId?: string;
  url: string;
  headers?: Record<string, string>;
  /** base64 SHA-256 of the expected SPKI (not the "sha256/" text). */
  pin: string;
  /** Idle timeout: how long to wait for the next bytes. */
  timeoutMs?: number;
};

export function request(opts: PinnedOpts & { method: string; body?: string }): Promise<NativeResponse> {
  return Native.request(
    opts.requestId ?? newRequestId(),
    opts.method,
    opts.url,
    opts.headers ?? {},
    opts.body ?? null,
    opts.pin,
    opts.timeoutMs ?? 30_000,
  );
}

/** Streams a GET into `destPath`: 200 replaces the file, 206 appends to it. */
export function download(opts: PinnedOpts & { destPath: string }): Promise<NativeResponse> {
  return Native.download(
    opts.requestId ?? newRequestId(),
    opts.url,
    opts.headers ?? {},
    opts.pin,
    opts.destPath,
    opts.timeoutMs ?? 60_000,
  );
}

/** PUTs bytes [offset, offset + length) of a local file, with X-Chunk-SHA256 set natively. */
export function uploadChunk(
  opts: PinnedOpts & { filePath: string; offset: number; length: number },
): Promise<NativeResponse> {
  return Native.uploadChunk(
    opts.requestId ?? newRequestId(),
    opts.url,
    opts.headers ?? {},
    opts.pin,
    opts.filePath,
    opts.offset,
    opts.length,
    opts.timeoutMs ?? 6 * 60_000,
  );
}

/** SHA-256 (lowercase hex) and size of a local file. */
export function hashFile(path: string, requestId = newRequestId()): Promise<{ sha256: string; size: number }> {
  return Native.hashFile(requestId, path);
}

export function cancel(requestId: string): void {
  Native.cancel(requestId);
}

/** Byte progress of downloads, upload chunks and hashing, by requestId (~5 per second). */
export function addProgressListener(listener: (e: ProgressEvent) => void): EventSubscription {
  return Native.addListener("onTransferProgress", listener);
}

export type SocketHandlers = {
  onOpen: () => void;
  onMessage: (text: string) => void;
  /** Called exactly once, also after close(). */
  onClose: (e: SocketCloseEvent) => void;
};

export type PinnedSocket = {
  send(text: string): void;
  close(): void;
};

/** Opens a WebSocket (wss://…) that only accepts the certificate whose key hash is `pin`. */
export function openSocket(
  opts: { url: string; headers?: Record<string, string>; pin: string },
  handlers: SocketHandlers,
): PinnedSocket {
  const socketId = newRequestId();
  const subs = [
    Native.addListener("onSocketOpen", (e) => {
      if (e.socketId === socketId) handlers.onOpen();
    }),
    Native.addListener("onSocketMessage", (e) => {
      if (e.socketId === socketId) handlers.onMessage(e.text);
    }),
    Native.addListener("onSocketClose", (e) => {
      if (e.socketId !== socketId) return;
      subs.forEach((s) => s.remove());
      handlers.onClose(e);
    }),
  ];
  Native.openSocket(socketId, opts.url, opts.headers ?? {}, opts.pin);
  return {
    send: (text) => Native.socketSend(socketId, text),
    close: () => Native.socketClose(socketId),
  };
}
