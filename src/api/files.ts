// Shares, folders and file details (mobile_app_reqs.md §9, need `browse`), and
// file management (phase6_above_reqs.md §4–8: rename, new folder, move, delete).
//
// Management needs its permission AND a writable share (see canManage), and
// every change gives the item a new `id` (IDs encode the path).

import type { HostRecord } from "../../data/hosts";
import { authedRequest } from "./auth";
import type { Permission } from "./devices";
import {
  fileHashPath,
  fileMovePath,
  filePath,
  fileRenamePath,
  jobPath,
  shareDirectoriesPath,
  shareFilesPath,
  sharePath,
  sharesPath,
} from "./paths";

export type Share = { id: string; name: string; writable: boolean; created_at_ms: number };

export type FileEntry = {
  /** Opaque file ID: use it as-is for details and downloads, never parse it. */
  id: string;
  name: string;
  type: "directory" | "file";
  /** Path inside the share, starting with "/". */
  path: string;
  /** Files only. */
  size?: number;
  modified_ms?: number;
  /** Files only. */
  mime?: string;
  /**
   * The host can probably make a preview (GET /api/files/{id}/preview). Only
   * ever true; missing means false. A hint: the preview can still be refused (415).
   */
  preview?: boolean;
};

export type FolderPage = {
  share_id: string;
  path: string;
  total: number;
  offset: number;
  limit: number;
  entries: FileEntry[];
};

export type SortKey = "name" | "size" | "modified";
export type SortOrder = "asc" | "desc";

export const PAGE_SIZE = 200;

export async function listShares(host: HostRecord): Promise<Share[]> {
  return (await authedRequest<{ shares: Share[] }>(host, "GET", sharesPath)).shares;
}

export const getShare = (host: HostRecord, shareId: string) =>
  authedRequest<Share>(host, "GET", sharePath(shareId));

/** One page of a folder. Folders always come before files. */
export function listFolder(
  host: HostRecord,
  shareId: string,
  opts: { path?: string; sort?: SortKey; order?: SortOrder; offset?: number; limit?: number; signal?: AbortSignal } = {},
): Promise<FolderPage> {
  const query = [
    `path=${encodeURIComponent(opts.path ?? "/")}`,
    `sort=${opts.sort ?? "name"}`,
    `order=${opts.order ?? "asc"}`,
    `offset=${opts.offset ?? 0}`,
    `limit=${opts.limit ?? PAGE_SIZE}`,
  ].join("&");
  return authedRequest<FolderPage>(host, "GET", `${shareFilesPath(shareId)}?${query}`, undefined, { signal: opts.signal });
}

export const getFile = (host: HostRecord, fileId: string) =>
  authedRequest<FileEntry>(host, "GET", filePath(fileId));

/** SHA-256 of a file on the host, to verify a download (needs `read`). */
export const getFileHash = (host: HostRecord, fileId: string, signal?: AbortSignal) =>
  authedRequest<{ sha256: string; size: number; etag: string }>(host, "GET", fileHashPath(fileId), undefined, {
    signal,
    // The host reads the whole file and has no timeout for this (§9).
    timeoutMs: 30 * 60_000,
  });

// ---------------------------------------------------------------------------
// Management (phase6_above_reqs.md)

export type ManageAction = "upload" | "newFolder" | "rename" | "move" | "delete";

const actionPermission: Record<ManageAction, Permission> = {
  upload: "upload",
  newFolder: "upload",
  rename: "rename",
  move: "move",
  delete: "delete",
};

/** §1: offer an action only when the device has the permission AND the share is writable. */
export function canManage(action: ManageAction, permissions: readonly Permission[], share: Share | undefined): boolean {
  return !!share?.writable && permissions.includes(actionPermission[action]);
}

/** §4. Returns the entry with its new `id`. 409 = the name is taken. */
export const renameItem = (host: HostRecord, fileId: string, name: string) =>
  authedRequest<FileEntry>(host, "POST", fileRenamePath(fileId), { name });

/** §5. One level at a time; the parent must exist. 409 = the name is taken. */
export const createFolder = (host: HostRecord, shareId: string, parentPath: string, name: string) =>
  authedRequest<FileEntry>(host, "POST", shareDirectoriesPath(shareId), { path: parentPath, name });

export type JobState = "running" | "done" | "failed" | "cancelled";

/** §7. A move between disks, running on the host. */
export type MoveJob = {
  id: string;
  kind: "move";
  state: JobState;
  source: { share_id: string; path: string };
  destination: { share_id: string; path: string };
  bytes_total: number;
  bytes_copied: number;
  created_at_ms: number;
  finished_at_ms?: number;
  /** When done: the moved entry. */
  item?: FileEntry;
  /** When done, sometimes: part of the original couldn't be deleted. */
  warning?: string;
  /** When failed: why. */
  error?: string;
};

export type MoveResult =
  /** Same disk: done instantly. */
  | { kind: "done"; entry: FileEntry }
  /** Another disk: copying in the background. Poll the job. */
  | { kind: "job"; job: MoveJob };

/**
 * §6. Moves an item into the folder `destPath` of `destShareId` (keeping its name).
 * 200 → done, 202 → job. 409 = the name is taken there; 400 = into itself.
 */
export async function moveItem(
  host: HostRecord,
  fileId: string,
  fromShareId: string,
  destShareId: string,
  destPath: string,
): Promise<MoveResult> {
  const body = destShareId === fromShareId ? { path: destPath } : { share_id: destShareId, path: destPath };
  const result = await authedRequest<FileEntry | MoveJob>(host, "POST", fileMovePath(fileId), body);
  return "state" in result && "kind" in result ? { kind: "job", job: result } : { kind: "done", entry: result as FileEntry };
}

export const getJob = (host: HostRecord, jobId: string) => authedRequest<MoveJob>(host, "GET", jobPath(jobId));

/** §7.2. 409 if the job already finished. */
export const cancelJob = (host: HostRecord, jobId: string) => authedRequest<unknown>(host, "DELETE", jobPath(jobId));

/** §8. A file, or a folder with everything in it. */
export const deleteItem = (host: HostRecord, fileId: string) =>
  authedRequest<{ deleted: "trash" | "permanent" }>(host, "DELETE", filePath(fileId));

/**
 * Checks a new file or folder name against the host's rules (§2). Returns a
 * message for the user, or null if the name is fine.
 */
export function validateName(name: string): string | null {
  if (!name.trim()) return "Enter a name.";
  if (/[/\\]/.test(name)) return "Names can't contain / or \\.";
  if (name === "." || name === "..") return "That name isn't allowed.";
  if (/[\u0000-\u001f\u007f]/.test(name)) return "Names can't contain control characters.";
  if (new TextEncoder().encode(name).length > 255) return "That name is too long.";
  if (/^\.riftview-.*\.part$/.test(name)) return "That name is reserved by RiftView.";
  return null;
}
