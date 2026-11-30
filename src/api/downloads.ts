// Downloads (mobile_app_reqs.md §9 "Download"): streamed straight to disk by the
// native module, never buffered in JS, and resumed safely:
//
//   - keep the partial file and its ETag (data/transfers.ts)
//   - resume with  Range: bytes=<have>-  +  If-Range: <ETag>
//   - 206 → appended;  200 → the file changed on the host, so it started over
//   - fewer bytes than Content-Length → cut short (edited on the host): resume
//
// Finished files go to Documents/Downloads, which shows up in the Files app
// under On My iPhone › RiftView (expo-file-system "enableFileSharing").

import { Directory, File, Paths } from "expo-file-system";
import type { HostRecord } from "../../data/hosts";
import { enforceCacheCap } from "./cache";
import {
  downloadKey,
  getDownloadRecord,
  removeDownloadRecord,
  saveDownloadRecord,
  type DownloadRecord,
} from "../../data/transfers";
import * as Tls from "../../modules/riftview-tls";
import { connectionOf, withToken } from "./auth";
import { AbortedError, ApiError, baseUrl, throwIfError, withAbort } from "./client";
import { fileDownloadPath } from "./paths";
import { onRequestProgress } from "./progress";

/** Where finished downloads are kept (visible in the Files app). */
export const downloadsDirectory = () => new Directory(Paths.document, "Downloads");
/** Files opened with "Open": temporary, the system may clear them. */
export const openedDirectory = () => new Directory(Paths.cache, "Opened");
const partialsDirectory = () => new Directory(Paths.cache, "Partial downloads");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** "photo.jpg" → "photo (1).jpg" … until the name is free in `dir`. */
function freeName(dir: Directory, name: string): string {
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  let candidate = name;
  for (let n = 1; new File(dir, candidate).exists; n++) candidate = `${base} (${n})${ext}`;
  return candidate;
}

/** Strips characters that aren't allowed in a local file name. */
const safeName = (name: string) => name.replace(/[/\\:\u0000-\u001f]/g, "_") || "download";

/** Total size from "bytes 0-99/1234" or "bytes * /1234". */
function totalFromContentRange(value: string | undefined): number | null {
  const m = value?.match(/\/(\d+)\s*$/);
  return m ? Number(m[1]) : null;
}

export type DownloadProgress = { bytes: number; total: number };

/**
 * Downloads a file from the host into `destDir` (Downloads by default),
 * resuming a partial download of the same file if there is one.
 * Resolves with the saved file's URI.
 */
export async function runDownload(opts: {
  host: HostRecord;
  fileId: string;
  name: string;
  /** From the folder listing; used for progress until the host says. */
  size?: number;
  destDir?: Directory;
  signal?: AbortSignal;
  onProgress?: (p: DownloadProgress) => void;
}): Promise<string> {
  const { host, fileId, signal } = opts;
  const key = downloadKey(host.deviceId, fileId);

  const partials = partialsDirectory();
  if (!partials.exists) partials.create({ intermediates: true, idempotent: true });

  let record: DownloadRecord = (await getDownloadRecord(key)) ?? {
    key,
    deviceId: host.deviceId,
    fileId,
    name: opts.name,
    partUri: new File(partials, `${fileId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80)}.part`).uri,
    etag: null,
  };

  let total = opts.size ?? -1;
  let busy = 0;

  for (let attempt = 0; attempt < 12; attempt++) {
    if (signal?.aborted) throw new AbortedError();
    const part = new File(record.partUri);
    let have = part.exists ? (part.size ?? 0) : 0;
    if (have > 0 && !record.etag) {
      // A partial file without its ETag can't be resumed safely.
      part.delete();
      have = 0;
    }

    const res = await withToken(host, (token) =>
      withAbort(signal, async (requestId) => {
        const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
        if (have > 0 && record.etag) {
          headers.Range = `bytes=${have}-`;
          headers["If-Range"] = record.etag;
        }
        const stop = onRequestProgress(requestId, (bytes) =>
          opts.onProgress?.({ bytes: have + bytes, total }),
        );
        try {
          const r = await Tls.download({
            requestId,
            url: baseUrl(connectionOf(host)) + fileDownloadPath(fileId),
            headers,
            pin: host.pin,
            destPath: record.partUri,
          });
          if (r.status === 401) throwIfError(r); // withToken logs in again and retries
          return r;
        } finally {
          stop();
        }
      }),
    );

    if (res.status === 200 || res.status === 206) {
      // 200 = whole file (new download, or the file changed so it started over).
      const etag = res.headers.etag ?? null;
      if (etag !== record.etag) {
        record = { ...record, etag };
        await saveDownloadRecord(record);
      }
      total =
        res.status === 206
          ? (totalFromContentRange(res.headers["content-range"]) ?? total)
          : Number(res.headers["content-length"] ?? total);
    } else if (res.status === 416) {
      // Range past the end: either we already have it all, or the file shrank.
      const real = totalFromContentRange(res.headers["content-range"]);
      if (real !== null && real === have) {
        total = real;
      } else {
        part.delete();
        continue;
      }
    } else if (res.status === 429) {
      // Device or host busy with other transfers.
      await sleep(Math.min(2000 * 2 ** busy++, 15_000));
      continue;
    } else if (res.status === 404) {
      throw new ApiError(404, "not_found", "This file was moved or deleted on the host.");
    } else {
      throwIfError(res);
    }

    const size = new File(record.partUri).size ?? 0;
    if (total >= 0 && size < total) continue; // cut short: resume
    if (res.incomplete && total < 0) continue;

    // Complete: move it into place under a free name.
    const dir = opts.destDir ?? downloadsDirectory();
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
    const dest = new File(dir, freeName(dir, safeName(opts.name)));
    new File(record.partUri).moveSync(dest);
    await removeDownloadRecord(key);
    opts.onProgress?.({ bytes: size, total: size });
    return dest.uri;
  }
  throw new Error("The download kept getting interrupted. Try again.");
}

/** Deletes a partial download and its record (the user cancelled it). */
export async function discardPartialDownload(host: HostRecord, fileId: string): Promise<void> {
  const key = downloadKey(host.deviceId, fileId);
  const record = await getDownloadRecord(key);
  if (record) {
    const part = new File(record.partUri);
    if (part.exists) part.delete();
    await removeDownloadRecord(key);
  }
}

/** "Open": download into a temporary folder, replacing an older copy. */
export async function downloadForOpening(
  opts: Omit<Parameters<typeof runDownload>[0], "destDir">,
): Promise<string> {
  const dir = new Directory(openedDirectory(), opts.fileId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80));
  if (dir.exists) dir.delete();
  dir.create({ intermediates: true, idempotent: true });
  const uri = await runDownload({ ...opts, destDir: dir });
  // Keep the cache under its cap (1 GB): older opened files and previews go first.
  enforceCacheCap(dir.uri);
  return uri;
}
