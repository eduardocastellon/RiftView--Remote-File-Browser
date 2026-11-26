// Resumable, verified uploads (phase6_above_reqs.md §3).
//
//   1. hash the whole local file natively        → size + sha256
//   2. POST /api/transfers                       → upload id, chunk_size, missing_chunks
//   3. PUT each missing chunk (2 at a time); the native module reads, hashes
//      and sends each slice, so file bytes never pass through JS
//   4. POST /api/transfers/{id}/complete         → the new file (maybe "name (1).ext")
//
// The upload id is saved with the local file (data/transfers.ts), so an
// interrupted upload resumes from its missing chunks later.

import { File } from "expo-file-system";
import { removeUploadRecord, saveUploadRecord, type UploadRecord } from "../../data/transfers";
import type { HostRecord } from "../../data/hosts";
import * as Tls from "../../modules/riftview-tls";
import { authedRequest, connectionOf, withToken } from "./auth";
import { AbortedError, ApiError, baseUrl, ConnectionError, throwIfError, withAbort } from "./client";
import type { FileEntry } from "./files";
import { transferChunkPath, transferCompletePath, transferPath, transfersPath } from "./paths";
import { onRequestProgress } from "./progress";

export type UploadInfo = {
  id: string;
  share_id: string;
  path: string;
  name: string;
  size: number;
  sha256: string;
  chunk_size: number;
  chunk_count: number;
  received_count: number;
  missing_chunks: number[];
  created_at_ms: number;
  expires_at_ms: number;
};

/** Chunks sent at once. The device's 4 transfer slots also cover downloads (§9). */
const PARALLEL_CHUNKS = 2;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortedError());
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new AbortedError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

// --- Endpoints -------------------------------------------------------------

export const startUpload = (
  host: HostRecord,
  body: { share_id: string; path: string; name: string; size: number; sha256: string },
  signal?: AbortSignal,
) => authedRequest<UploadInfo>(host, "POST", transfersPath, body, { signal });

export const getUpload = (host: HostRecord, uploadId: string, signal?: AbortSignal) =>
  authedRequest<UploadInfo>(host, "GET", transferPath(uploadId), undefined, { signal });

/** This device's unfinished uploads, oldest first. */
export const listUploads = async (host: HostRecord) =>
  (await authedRequest<{ uploads: UploadInfo[] }>(host, "GET", transfersPath)).uploads;

export const cancelUpload = (host: HostRecord, uploadId: string) =>
  authedRequest<unknown>(host, "DELETE", transferPath(uploadId));

/** The host hashes the whole file first and has no timeout for this (§3.5). */
const completeUpload = (host: HostRecord, uploadId: string, signal?: AbortSignal) =>
  authedRequest<{ file: FileEntry; renamed: boolean }>(host, "POST", transferCompletePath(uploadId), undefined, {
    signal,
    timeoutMs: 60 * 60_000,
  });

/** PUTs one chunk; resolves with the HTTP status (non-2xx statuses are returned, not thrown). */
async function putChunk(
  host: HostRecord,
  upload: UploadInfo,
  index: number,
  localUri: string,
  signal: AbortSignal | undefined,
  onBytes: (bytes: number) => void,
): Promise<{ status: number; body: string }> {
  const offset = index * upload.chunk_size;
  const length = Math.min(upload.chunk_size, upload.size - offset);
  return withToken(host, (token) =>
    withAbort(signal, async (requestId) => {
      const stop = onRequestProgress(requestId, (bytes) => onBytes(bytes));
      try {
        const res = await Tls.uploadChunk({
          requestId,
          url: baseUrl(connectionOf(host)) + transferChunkPath(upload.id, index),
          headers: { Authorization: `Bearer ${token}` },
          pin: host.pin,
          filePath: localUri,
          offset,
          length,
        });
        if (res.status === 401) throwIfError(res); // withToken logs in again and retries
        return res;
      } finally {
        stop();
      }
    }),
  );
}

/** The upload no longer exists on the host (expired, cancelled, or its folder went away). */
class UploadGoneError extends Error {}

/** Sends one chunk with the retry rules from §3.3. */
async function sendChunk(
  host: HostRecord,
  upload: UploadInfo,
  index: number,
  localUri: string,
  signal: AbortSignal | undefined,
  onBytes: (bytes: number) => void,
): Promise<void> {
  let damaged = 0;
  let busy = 0;
  for (;;) {
    let res: { status: number; body: string };
    try {
      res = await putChunk(host, upload, index, localUri, signal, onBytes);
    } catch (e) {
      // Network hiccup: retry with backoff. Pin mismatch, abort and file errors stop.
      if (e instanceof ConnectionError && !e.pinMismatch && busy < 8) {
        await sleep(Math.min(1000 * 2 ** busy++, 15_000), signal);
        continue;
      }
      throw e;
    }
    onBytes(0);
    switch (res.status) {
      case 200:
        return;
      case 422: // damaged in transit: resend the same chunk
        if (++damaged > 5) throwIfError(res);
        continue;
      case 408: // took over 5 minutes
      case 429: // device busy with other transfers
        if (busy >= 8) throwIfError(res);
        await sleep(Math.min(1000 * 2 ** busy++, 15_000), signal);
        continue;
      case 404:
        throw new UploadGoneError("The upload no longer exists on the host.");
      default: // 400 (a bug), 403 (not allowed any more), 409 (being finished)
        throwIfError(res);
        return;
    }
  }
}

// --- Running an upload ------------------------------------------------------

export type UploadStage = "hashing" | "starting" | "uploading" | "finishing";

export type UploadProgress = { stage: UploadStage; bytes: number; total: number };

export type UploadTarget = { shareId: string; path: string; name: string };

/**
 * Uploads (or resumes) one local file. Resolves with the file the host saved,
 * whose name may differ (`renamed`). Abort to pause: the host keeps the
 * progress and the saved record lets it resume later. To cancel for good,
 * abort and then call `cancelUpload` + `removeUploadRecord`.
 */
export async function runUpload(opts: {
  host: HostRecord;
  localUri: string;
  target: UploadTarget;
  /** An earlier, unfinished upload of this file to resume. */
  resume?: UploadRecord;
  signal?: AbortSignal;
  onProgress?: (p: UploadProgress) => void;
}): Promise<{ file: FileEntry; renamed: boolean }> {
  const { host, localUri, target, signal } = opts;
  const report = (stage: UploadStage, bytes: number, total: number) => opts.onProgress?.({ stage, bytes, total });

  if (!new File(localUri).exists) throw new Error("The file to upload is no longer on this phone.");

  let record = opts.resume;
  let restarts = 0;

  for (;;) {
    // 1–2. Start a new upload, unless resuming one the host still has.
    let upload: UploadInfo | null = null;
    if (record) {
      try {
        upload = await getUpload(host, record.uploadId, signal);
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 404)) throw e;
        await removeUploadRecord(record.uploadId); // expired: start again
        record = undefined;
      }
    }
    if (!upload) {
      report("hashing", 0, 0);
      const { sha256, size } = await withAbort(signal, async (requestId) => {
        const stop = onRequestProgress(requestId, (bytes) => report("hashing", bytes, 0));
        try {
          return await Tls.hashFile(localUri, requestId);
        } finally {
          stop();
        }
      });
      report("starting", 0, size);
      upload = await startUpload(
        host,
        { share_id: target.shareId, path: target.path, name: target.name, size, sha256 },
        signal,
      );
      record = {
        uploadId: upload.id,
        deviceId: host.deviceId,
        localUri,
        shareId: target.shareId,
        path: target.path,
        name: target.name,
        size,
        sha256,
        startedAtMs: Date.now(),
      };
      await saveUploadRecord(record);
    }

    const total = upload.size;
    try {
      // 3. Send the missing chunks, a couple at a time.
      await sendMissingChunks(host, upload, localUri, signal, (bytes) => report("uploading", bytes, total));

      // 4. Finish. 409 = chunks still missing: re-check and send them.
      for (let attempt = 0; ; attempt++) {
        report("finishing", upload.size, upload.size);
        try {
          const result = await completeUpload(host, upload.id, signal);
          await removeUploadRecord(upload.id);
          return result;
        } catch (e) {
          if (e instanceof ApiError && e.status === 429 && attempt < 8) {
            await sleep(2000, signal);
            continue;
          }
          if (e instanceof ApiError && e.status === 409 && attempt < 3) {
            upload = await getUpload(host, upload.id, signal);
            await sendMissingChunks(host, upload, localUri, signal, (bytes) => report("uploading", bytes, total));
            continue;
          }
          throw e;
        }
      }
    } catch (e) {
      // The whole file didn't match (the host deleted the upload), or the upload
      // vanished: start over once from a fresh hash.
      const restart =
        e instanceof UploadGoneError || (e instanceof ApiError && (e.status === 422 || e.status === 404));
      if (!restart || restarts >= 1) throw e;
      restarts++;
      await removeUploadRecord(upload.id);
      record = undefined;
    }
  }
}

async function sendMissingChunks(
  host: HostRecord,
  upload: UploadInfo,
  localUri: string,
  signal: AbortSignal | undefined,
  onBytes: (bytes: number) => void,
): Promise<void> {
  const queue = [...upload.missing_chunks];
  const chunkBytes = (i: number) => Math.min(upload.chunk_size, upload.size - i * upload.chunk_size);
  // Bytes already on the host, plus the in-flight progress of each chunk.
  let done = upload.size - queue.reduce((sum, i) => sum + chunkBytes(i), 0);
  const inFlight = new Map<number, number>();
  const emit = () => onBytes(done + [...inFlight.values()].reduce((a, b) => a + b, 0));
  emit();

  async function worker() {
    for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
      const index = i;
      inFlight.set(index, 0);
      await sendChunk(host, upload, index, localUri, signal, (bytes) => {
        inFlight.set(index, bytes);
        emit();
      });
      inFlight.delete(index);
      done += chunkBytes(index);
      emit();
    }
  }

  await Promise.all(Array.from({ length: Math.min(PARALLEL_CHUNKS, queue.length) }, worker));
}

/** A readable message for an upload error (§3.2, §10). */
export function describeUploadError(e: unknown): string {
  if (e instanceof ApiError) {
    switch (e.status) {
      case 403: return "Uploads aren't allowed here. The share may be read-only, or this phone lacks permission.";
      case 404: return "The folder no longer exists on the host.";
      case 413: return "This file is bigger than the host allows.";
      case 429: return "The host is busy, or this phone already has 4 unfinished uploads. Try again shortly.";
      case 507: return "The host's disk doesn't have enough free space.";
      case 422: return "The file didn't arrive intact. Check it didn't change, then try again.";
      case 409: return "The host is already finishing this upload.";
    }
    return e.message;
  }
  return (e as Error).message || "The upload failed.";
}
