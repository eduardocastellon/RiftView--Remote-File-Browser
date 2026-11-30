// Previews made by the host (client_api_changes.txt "PREVIEWS"):
// GET /api/files/{id}/preview?size=1024|2048 → a small JPEG or PNG of a
// photo, cover art, video frame or document's first page. Needs "read".
//
// Fetched through the pinned native module into an on-disk cache:
//   Caches/Previews/<deviceId>/<file key>-<size>.<n>.<jpg|png>   the picture
//   Caches/Previews/<deviceId>/<file key>-<size>.json            ETag, size, modified_ms
//
//  - A kept preview is reused with NO request while the entry's size and
//    modified_ms match the ones saved with it (reopening a file, even after
//    restarting the app, is free).
//  - Otherwise it's fetched again with If-None-Match: 304 keeps the file.
//  - 415 / 403: remembered as "no preview" until the file changes.
//  - 404: the file is gone; the folder is told to refresh.
//  - 408 (host busy) and network errors: nothing remembered, retried later.
//  - At most 4 requests at once (urgent ones jump the queue).
//
// The picture's file name changes with every new version, so <Image>, which
// caches by URI, never shows an outdated one. The OS may clear Caches at any
// time; a missing file just means fetching again.

import { Directory, File, Paths } from "expo-file-system";
import * as Tls from "../../modules/riftview-tls";
import type { HostRecord } from "../../data/hosts";
import { folderChanged, parentFolder } from "../hooks/folder-events";
import { withToken } from "./auth";
import { AbortedError, ApiError, baseUrl, throwIfError, withAbort } from "./client";
import type { FileEntry } from "./files";
import { filePreviewPath } from "./paths";

/**
 * 1024: medium (cover art) · 2048: full screen. The host also offers 256
 * (list thumbnails), which the app doesn't use.
 */
export type PreviewSize = 1024 | 2048;

type Meta = {
  etag: string | null;
  /** The entry's size and modified_ms when this was saved. */
  size?: number;
  modified_ms?: number;
  /** Name of the picture file in the host's folder. */
  file?: string;
  /** 403 or 415: the host won't make one for this version of the file. */
  failed?: number;
};

const MAX_IN_FLIGHT = 4;
const TIMEOUT_MS = 45_000; // a big video or document can take a few seconds

// --- Where things are kept --------------------------------------------------

/** 64-bit FNV-1a as hex: file IDs encode whole paths, too long for file names. */
function hashId(id: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < id.length; i++) {
    const c = id.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x811c9dc5);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

const hostDirs = new Map<string, Directory>();
function hostDir(deviceId: string): Directory {
  let dir = hostDirs.get(deviceId);
  if (!dir) {
    dir = new Directory(Paths.cache, "Previews", deviceId.replace(/[^A-Za-z0-9_-]/g, "_"));
    dir.create({ intermediates: true, idempotent: true });
    hostDirs.set(deviceId, dir);
  }
  return dir;
}

/** The cache folder was emptied (Settings → Clear cache): forget what's in memory too. */
export function forgetPreviewCache(): void {
  hostDirs.clear();
  metas.clear();
}

const baseName = (fileId: string, size: PreviewSize) => `${hashId(fileId)}-${size}`;

// Metadata, read from disk once per file and size, then kept in memory.
const metas = new Map<string, Meta | null>();

function readMeta(dir: Directory, base: string): Meta | null {
  const key = `${dir.uri}${base}`;
  if (metas.has(key)) return metas.get(key)!;
  let meta: Meta | null = null;
  try {
    const file = new File(dir, `${base}.json`);
    if (file.exists) meta = JSON.parse(file.textSync()) as Meta;
  } catch {
    meta = null; // unreadable: treat as not kept
  }
  metas.set(key, meta);
  return meta;
}

function writeMeta(dir: Directory, base: string, meta: Meta): void {
  metas.set(`${dir.uri}${base}`, meta);
  try {
    new File(dir, `${base}.json`).writeSync(JSON.stringify(meta));
  } catch {
    // Not saved: it's only a cache, kept in memory for this run.
  }
}

const sameVersion = (meta: Meta, entry: FileEntry) => meta.size === entry.size && meta.modified_ms === entry.modified_ms;

function deleteQuietly(file: File | null | undefined) {
  try {
    if (file?.exists) file.delete();
  } catch {
    // Already gone, or in use: harmless in a cache.
  }
}

// --- Reading the cache --------------------------------------------------------

/**
 * A kept preview for this version of the file, usable without any request:
 * its file:// URI, or null. Synchronous, so a row can show it on first render.
 */
export function keptPreview(host: Pick<HostRecord, "deviceId">, entry: FileEntry, size: PreviewSize): string | null {
  if (!entry.preview) return null;
  const dir = hostDir(host.deviceId);
  const meta = readMeta(dir, baseName(entry.id, size));
  if (!meta || meta.failed || !meta.file || !sameVersion(meta, entry)) return null;
  const file = new File(dir, meta.file);
  return file.exists ? file.uri : null;
}

/** The host already refused (403/415) a preview for this version of the file. */
export function previewRefused(host: Pick<HostRecord, "deviceId">, entry: FileEntry, size: PreviewSize): boolean {
  const meta = readMeta(hostDir(host.deviceId), baseName(entry.id, size));
  return !!meta?.failed && sameVersion(meta, entry);
}

// --- Request queue ------------------------------------------------------------

let active = 0;
const waiting: (() => void)[] = [];

function acquire(signal: AbortSignal | undefined, urgent: boolean): Promise<void> {
  if (signal?.aborted) return Promise.reject(new AbortedError());
  if (active < MAX_IN_FLIGHT) {
    active++;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const go = () => {
      signal?.removeEventListener("abort", onAbort);
      active++;
      resolve();
    };
    const onAbort = () => {
      const i = waiting.indexOf(go);
      if (i >= 0) waiting.splice(i, 1);
      reject(new AbortedError());
    };
    if (urgent) waiting.unshift(go);
    else waiting.push(go);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function release() {
  active--;
  waiting.shift()?.();
}

// --- Fetching -------------------------------------------------------------------

/**
 * The preview's file:// URI, from the cache or the host. Resolves null when
 * there's no preview to show (not marked previewable, or refused with 403/415).
 * Throws on 404 (after telling the folder to refresh), 408, network errors and
 * cancellation; those aren't remembered, so a later call tries again.
 */
export async function fetchPreview(opts: {
  host: HostRecord;
  entry: FileEntry;
  size: PreviewSize;
  /** For 404: the folder holding the file is told to refresh. */
  shareId?: string;
  signal?: AbortSignal;
  /** Jump the queue (the viewer, not list thumbnails). */
  urgent?: boolean;
}): Promise<string | null> {
  const { host, entry, size, signal } = opts;
  if (!entry.preview || entry.type !== "file") return null;

  const dir = hostDir(host.deviceId);
  const base = baseName(entry.id, size);
  const kept = readMeta(dir, base);
  const keptFile = kept?.file ? new File(dir, kept.file) : null;
  if (kept && sameVersion(kept, entry)) {
    if (kept.failed) return null;
    if (keptFile?.exists) return keptFile.uri;
  }

  await acquire(signal, !!opts.urgent);
  const part = new File(dir, `${base}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.part`);
  try {
    const headers: Record<string, string> = { Accept: "image/jpeg, image/png" };
    if (kept?.etag && keptFile?.exists) headers["If-None-Match"] = kept.etag;

    const res = await withToken(host, (token) =>
      withAbort(signal, async (requestId) => {
        const r = await Tls.download({
          requestId,
          url: baseUrl(host) + filePreviewPath(entry.id, size),
          headers: { ...headers, Authorization: `Bearer ${token}` },
          pin: host.pin,
          destPath: part.uri,
          timeoutMs: TIMEOUT_MS,
        });
        if (r.status === 401) throwIfError(r); // withToken logs in again and retries
        return r;
      }),
    );

    const version = { size: entry.size, modified_ms: entry.modified_ms };

    if (res.status === 200) {
      const expected = Number(res.headers["content-length"] ?? -1);
      if (res.incomplete || (expected >= 0 && res.bytesWritten < expected)) {
        throw new Error("The preview was cut short.");
      }
      const ext = (res.headers["content-type"] ?? "").includes("png") ? "png" : "jpg";
      const name = `${base}.${Date.now().toString(36)}.${ext}`;
      part.moveSync(new File(dir, name));
      deleteQuietly(keptFile);
      writeMeta(dir, base, { etag: res.headers.etag ?? null, ...version, file: name });
      return new File(dir, name).uri;
    }

    if (res.status === 304 && kept?.file && keptFile?.exists) {
      // Unchanged on the host: keep the picture, remember the entry's new size/date.
      writeMeta(dir, base, { ...kept, ...version, failed: undefined });
      return keptFile.uri;
    }

    if (res.status === 403 || res.status === 415) {
      deleteQuietly(keptFile);
      writeMeta(dir, base, { etag: null, ...version, failed: res.status });
      return null;
    }

    if (res.status === 404 && opts.shareId) folderChanged(opts.shareId, parentFolder(entry.path));
    throwIfError(res);
    throw new ApiError(res.status, null, `HTTP ${res.status}`); // e.g. a 304 without a kept copy
  } finally {
    deleteQuietly(part);
    release();
  }
}
