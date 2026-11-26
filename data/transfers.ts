// Transfer state that must survive the app closing (phase6_above_reqs.md §3, §7;
// mobile_app_reqs.md §9 "Resuming safely"). Stored in the SQLite key-value store.
//  - Uploads: the host's upload id + the local file, so an upload resumes later.
//  - Downloads: the partial file + its ETag, so a download resumes safely.
//  - Move jobs: the job id, so progress can be checked after reconnecting.
// Records are per host (deviceId) and removed when the transfer ends.

import Storage from "expo-sqlite/kv-store";

export type UploadRecord = {
  /** Host's upload id ("upl_…"). */
  uploadId: string;
  deviceId: string;
  /** Local file being uploaded (file:// URI). */
  localUri: string;
  shareId: string;
  /** Target folder inside the share. */
  path: string;
  name: string;
  size: number;
  sha256: string;
  startedAtMs: number;
};

export type DownloadRecord = {
  /** `${deviceId}:${fileId}`. */
  key: string;
  deviceId: string;
  fileId: string;
  name: string;
  /** Partial file (file:// URI). */
  partUri: string;
  /** ETag of the version being downloaded, for If-Range. */
  etag: string | null;
};

export type JobRecord = {
  jobId: string;
  deviceId: string;
  /** e.g. "Moving “2019” to Archive" */
  label: string;
  sourceShareId: string;
  sourceFolder: string;
  destShareId: string;
  destFolder: string;
};

const UPLOADS_KEY = "riftview.transfers.uploads";
const DOWNLOADS_KEY = "riftview.transfers.downloads";
const JOBS_KEY = "riftview.transfers.jobs";

async function readList<T>(key: string): Promise<T[]> {
  const raw = await Storage.getItem(key);
  if (!raw) return [];
  try {
    return JSON.parse(raw) as T[];
  } catch {
    return [];
  }
}

// Serialise writes so concurrent transfers don't overwrite each other's changes.
let writeChain: Promise<unknown> = Promise.resolve();
function updateList<T>(key: string, change: (list: T[]) => T[]): Promise<void> {
  const next = writeChain.then(async () => {
    const list = await readList<T>(key);
    await Storage.setItem(key, JSON.stringify(change(list)));
  });
  writeChain = next.catch(() => {});
  return next;
}

// Uploads

export const listUploadRecords = async (deviceId: string) =>
  (await readList<UploadRecord>(UPLOADS_KEY)).filter((r) => r.deviceId === deviceId);

export const saveUploadRecord = (record: UploadRecord) =>
  updateList<UploadRecord>(UPLOADS_KEY, (list) => [...list.filter((r) => r.uploadId !== record.uploadId), record]);

export const removeUploadRecord = (uploadId: string) =>
  updateList<UploadRecord>(UPLOADS_KEY, (list) => list.filter((r) => r.uploadId !== uploadId));

// Downloads

export const downloadKey = (deviceId: string, fileId: string) => `${deviceId}:${fileId}`;

export const getDownloadRecord = async (key: string) =>
  (await readList<DownloadRecord>(DOWNLOADS_KEY)).find((r) => r.key === key) ?? null;

export const saveDownloadRecord = (record: DownloadRecord) =>
  updateList<DownloadRecord>(DOWNLOADS_KEY, (list) => [...list.filter((r) => r.key !== record.key), record]);

export const removeDownloadRecord = (key: string) =>
  updateList<DownloadRecord>(DOWNLOADS_KEY, (list) => list.filter((r) => r.key !== key));

// Move jobs

export const listJobRecords = async (deviceId: string) =>
  (await readList<JobRecord>(JOBS_KEY)).filter((r) => r.deviceId === deviceId);

export const saveJobRecord = (record: JobRecord) =>
  updateList<JobRecord>(JOBS_KEY, (list) => [...list.filter((r) => r.jobId !== record.jobId), record]);

export const removeJobRecord = (jobId: string) =>
  updateList<JobRecord>(JOBS_KEY, (list) => list.filter((r) => r.jobId !== jobId));

/** Forgetting a host drops its transfer records too. */
export async function removeTransferRecordsForHost(deviceId: string): Promise<void> {
  await updateList<UploadRecord>(UPLOADS_KEY, (list) => list.filter((r) => r.deviceId !== deviceId));
  await updateList<DownloadRecord>(DOWNLOADS_KEY, (list) => list.filter((r) => r.deviceId !== deviceId));
  await updateList<JobRecord>(JOBS_KEY, (list) => list.filter((r) => r.deviceId !== deviceId));
}
