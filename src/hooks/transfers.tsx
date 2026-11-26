// Uploads, downloads and move jobs for one browsing session.
//
// - Uploads run one at a time (each sends 2 chunks at once), downloads 2 at a
//   time, so together they stay within the host's 4 transfers per device (§9).
// - Leaving the session pauses everything: uploads keep their progress on the
//   host and resume the next time this host is opened; partial downloads are
//   kept and resume if downloaded again; move jobs keep running on the host
//   and are checked again next time.
// - Finished uploads, moves and deletes tell open folder screens to reload.

import { File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert } from "react-native";
import {
    listJobRecords,
    listUploadRecords,
    removeJobRecord,
    removeUploadRecord,
    saveJobRecord,
    type JobRecord,
    type UploadRecord,
} from "../../data/transfers";
import { ApiError, isAborted } from "../api/client";
import { discardPartialDownload, downloadForOpening, runDownload } from "../api/downloads";
import { cancelJob, getJob, type FileEntry, type MoveJob } from "../api/files";
import { cancelUpload, describeUploadError, listUploads, runUpload, type UploadTarget } from "../api/uploads";
import { folderChanged, parentFolder } from "./folder-events";
import { useSessionInfo } from "./session-info";

export type TransferKind = "upload" | "download" | "open" | "move";
export type TransferState = "queued" | "running" | "done" | "failed" | "cancelled" | "paused";

export type Transfer = {
    id: string;
    kind: TransferKind;
    /** File or folder name. */
    label: string;
    /** e.g. "Hashing…", "to /Photos", "Saved to Downloads". */
    detail?: string;
    state: TransferState;
    bytes: number;
    /** 0 or less when unknown. */
    total: number;
    /** Error, or a note about the result (e.g. "Saved as “IMG (1).mov”"). */
    message?: string;
    /** Finished downloads: the saved file, for the Share button. */
    localUri?: string;
};

export type PickedFile = { uri: string; name: string };

type TransfersValue = {
    transfers: Transfer[];
    /** Queued or running. */
    activeCount: number;
    uploadFiles: (files: PickedFile[], target: Omit<UploadTarget, "name">) => void;
    download: (entry: FileEntry, shareId: string) => void;
    /** Downloads to a temporary folder, then opens the share / open-in sheet. */
    open: (entry: FileEntry, shareId: string) => void;
    /** Follows a move between disks (a 202 from POST /move). */
    trackMove: (job: MoveJob, info: Omit<JobRecord, "jobId" | "deviceId">) => void;
    cancel: (id: string) => void;
    clearFinished: () => void;
    share: (uri: string) => void;
};

const TransfersContext = createContext<TransfersValue | null>(null);

export function useTransfers(): TransfersValue {
    const value = useContext(TransfersContext);
    if (!value) throw new Error("useTransfers must be used inside a session (TransfersProvider).");
    return value;
}

/** Runs at most `limit` tasks at once, in order. */
class TaskQueue {
    private running = 0;
    private items: { id: string; start: () => Promise<void> }[] = [];
    constructor(private readonly limit: number) {}
    push(id: string, start: () => Promise<void>) {
        this.items.push({ id, start });
        this.pump();
    }
    remove(id: string): boolean {
        const before = this.items.length;
        this.items = this.items.filter((i) => i.id !== id);
        return this.items.length !== before;
    }
    clear() {
        this.items = [];
    }
    private pump() {
        while (this.running < this.limit && this.items.length > 0) {
            const item = this.items.shift()!;
            this.running++;
            item.start().finally(() => {
                this.running--;
                this.pump();
            });
        }
    }
}

let nextTransferId = 0;
const newTransferId = () => `t${++nextTransferId}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Picked files are copied into the cache; remove the copy once uploaded. */
function deleteIfCached(uri: string) {
    try {
        if (uri.startsWith(Paths.cache.uri)) {
            const f = new File(uri);
            if (f.exists) f.delete();
        }
    } catch {
        // Not important if it stays; the system clears the cache.
    }
}

export function TransfersProvider({ children }: { children: ReactNode }) {
    // Both stable for the whole session (see the resume effect below).
    const { loadHost, refresh } = useSessionInfo();
    const [transfers, setTransfers] = useState<Transfer[]>([]);
    const [uploadQueue] = useState(() => new TaskQueue(1));
    const [downloadQueue] = useState(() => new TaskQueue(2));

    // Per transfer: how to stop it, and whether the user cancelled (vs paused).
    const controllers = useRef(new Map<string, { abort: AbortController; cancelled: boolean; cancel?: () => Promise<void> }>());
    // Aborted when the session ends: pauses everything still running.
    const lifetime = useRef<AbortController | null>(null);

    const add = useCallback((t: Transfer) => setTransfers((prev) => [t, ...prev]), []);
    const update = useCallback(
        (id: string, patch: Partial<Transfer>) => setTransfers((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t))),
        [],
    );

    /** A controller for a transfer that also aborts when the session ends. */
    const controllerFor = useCallback((id: string, cancel?: () => Promise<void>) => {
        const abort = new AbortController();
        lifetime.current?.signal.addEventListener("abort", () => abort.abort(), { once: true });
        const entry = { abort, cancelled: false, cancel };
        controllers.current.set(id, entry);
        return entry;
    }, []);

    // --- Uploads -----------------------------------------------------------

    const queueUpload = useCallback(
        (localUri: string, target: UploadTarget, resume?: UploadRecord) => {
            const id = newTransferId();
            add({ id, kind: "upload", label: target.name, detail: `to ${target.path}`, state: "queued", bytes: 0, total: 0 });
            uploadQueue.push(id, async () => {
                const host = await loadHost();
                const ctl = controllerFor(id, async () => {
                    // Cancel for good: drop the host's partial data and our record.
                    const records = await listUploadRecords(host.deviceId);
                    for (const r of records.filter((r) => r.localUri === localUri)) {
                        await cancelUpload(host, r.uploadId).catch(() => {});
                        await removeUploadRecord(r.uploadId);
                    }
                });
                if (ctl.abort.signal.aborted) return;
                update(id, { state: "running" });
                try {
                    const { file, renamed } = await runUpload({
                        host,
                        localUri,
                        target,
                        resume,
                        signal: ctl.abort.signal,
                        onProgress: ({ stage, bytes, total }) =>
                            update(id, {
                                bytes,
                                total,
                                detail:
                                    stage === "hashing" ? "Preparing…"
                                    : stage === "finishing" ? "Verifying on the host…"
                                    : `to ${target.path}`,
                            }),
                    });
                    update(id, {
                        state: "done",
                        detail: `to ${target.path}`,
                        message: renamed ? `Saved as “${file.name}” (the name was taken)` : undefined,
                    });
                    folderChanged(target.shareId, target.path);
                    deleteIfCached(localUri);
                } catch (e) {
                    if (isAborted(e)) {
                        if (!ctl.cancelled) update(id, { state: "paused", detail: "Resumes next time you open this host" });
                    } else {
                        update(id, { state: "failed", message: describeUploadError(e) });
                        if (e instanceof ApiError && e.status === 403) refresh().catch(() => {});
                    }
                } finally {
                    controllers.current.delete(id);
                }
            });
        },
        [add, update, uploadQueue, loadHost, controllerFor, refresh],
    );

    const uploadFiles = useCallback(
        (files: PickedFile[], target: Omit<UploadTarget, "name">) => {
            for (const f of files) queueUpload(f.uri, { shareId: target.shareId, path: target.path, name: f.name });
        },
        [queueUpload],
    );

    // --- Downloads ---------------------------------------------------------

    const share = useCallback((uri: string) => {
        Sharing.shareAsync(uri).catch((e) => Alert.alert("Couldn't share the file", (e as Error).message));
    }, []);

    const queueDownload = useCallback(
        (entry: FileEntry, shareId: string, mode: "download" | "open") => {
            const id = newTransferId();
            add({ id, kind: mode, label: entry.name, state: "queued", bytes: 0, total: entry.size ?? 0 });
            downloadQueue.push(id, async () => {
                const host = await loadHost();
                const ctl = controllerFor(id, () => discardPartialDownload(host, entry.id));
                if (ctl.abort.signal.aborted) return;
                update(id, { state: "running", detail: mode === "open" ? "Opening…" : undefined });
                try {
                    const opts = {
                        host,
                        fileId: entry.id,
                        name: entry.name,
                        size: entry.size,
                        signal: ctl.abort.signal,
                        onProgress: ({ bytes, total }: { bytes: number; total: number }) => update(id, { bytes, total }),
                    };
                    const uri = mode === "open" ? await downloadForOpening(opts) : await runDownload(opts);
                    update(id, {
                        state: "done",
                        localUri: uri,
                        detail: mode === "open" ? "Opened" : "Saved to Files › RiftView › Downloads",
                    });
                    if (mode === "open") share(uri);
                } catch (e) {
                    if (isAborted(e)) {
                        if (!ctl.cancelled) update(id, { state: "paused", detail: "Download it again to resume" });
                    } else {
                        const message = (e as Error).message || "The download failed.";
                        update(id, { state: "failed", message });
                        if (mode === "open") Alert.alert(`Couldn't open “${entry.name}”`, message);
                        // Moved or deleted on the host: show the folder as it is now.
                        if (e instanceof ApiError && e.status === 404) folderChanged(shareId, parentFolder(entry.path));
                    }
                } finally {
                    controllers.current.delete(id);
                }
            });
        },
        [add, update, downloadQueue, loadHost, controllerFor, share],
    );

    const download = useCallback((entry: FileEntry, shareId: string) => queueDownload(entry, shareId, "download"), [queueDownload]);
    const open = useCallback((entry: FileEntry, shareId: string) => queueDownload(entry, shareId, "open"), [queueDownload]);

    // --- Move jobs ---------------------------------------------------------

    const pollJob = useCallback(
        async (id: string, record: JobRecord) => {
            const host = await loadHost();
            controllerFor(id, async () => {
                await cancelJob(host, record.jobId).catch(() => {});
            });
            let failures = 0;
            try {
                while (!lifetime.current?.signal.aborted) {
                    let job: MoveJob;
                    try {
                        job = await getJob(host, record.jobId);
                        failures = 0;
                    } catch (e) {
                        if (e instanceof ApiError && e.status === 404) {
                            // Finished over 24 hours ago, or the host forgot it.
                            update(id, { state: "done", detail: "Finished", message: "The host no longer has this job's result." });
                            await removeJobRecord(record.jobId);
                            folderChanged(record.sourceShareId, record.sourceFolder);
                            folderChanged(record.destShareId, record.destFolder);
                            return;
                        }
                        if (++failures > 5) throw e;
                        await sleep(3000);
                        continue;
                    }
                    if (job.state === "running") {
                        update(id, {
                            state: "running",
                            bytes: job.bytes_copied,
                            total: job.bytes_total,
                            detail: job.bytes_total > 0 ? `to ${record.destFolder}` : "Measuring…",
                        });
                        await sleep(1500);
                        continue;
                    }
                    await removeJobRecord(record.jobId);
                    folderChanged(record.sourceShareId, record.sourceFolder);
                    folderChanged(record.destShareId, record.destFolder);
                    if (job.state === "done") {
                        update(id, { state: "done", detail: `Moved to ${record.destFolder}`, message: job.warning });
                        if (job.warning) Alert.alert("Moved, with a warning", job.warning);
                    } else if (job.state === "failed") {
                        update(id, { state: "failed", message: job.error ?? "The move failed. The original wasn't changed." });
                    } else {
                        update(id, { state: "cancelled", detail: "The original wasn't changed" });
                    }
                    return;
                }
            } catch (e) {
                if (!isAborted(e)) update(id, { state: "failed", message: (e as Error).message });
            } finally {
                controllers.current.delete(id);
            }
        },
        [loadHost, controllerFor, update],
    );

    const trackMove = useCallback(
        (job: MoveJob, details: Omit<JobRecord, "jobId" | "deviceId">) => {
            const id = newTransferId();
            add({ id, kind: "move", label: details.label, state: "running", bytes: 0, total: 0, detail: "Starting…" });
            loadHost().then(async (host) => {
                const record: JobRecord = { ...details, jobId: job.id, deviceId: host.deviceId };
                await saveJobRecord(record);
                pollJob(id, record);
            });
        },
        [add, loadHost, pollJob],
    );

    // --- Cancel ------------------------------------------------------------

    const cancel = useCallback(
        (id: string) => {
            if (uploadQueue.remove(id) || downloadQueue.remove(id)) {
                update(id, { state: "cancelled" });
                return;
            }
            const ctl = controllers.current.get(id);
            if (!ctl) return;
            ctl.cancelled = true;
            const isJob = transfers.find((t) => t.id === id)?.kind === "move";
            if (isJob) {
                // The job notices and reports "cancelled"; keep polling until it does.
                ctl.cancel?.().catch(() => {});
                return;
            }
            ctl.abort.abort();
            update(id, { state: "cancelled" });
            ctl.cancel?.().catch(() => {});
        },
        [uploadQueue, downloadQueue, update, transfers],
    );

    const clearFinished = useCallback(
        () => setTransfers((prev) => prev.filter((t) => t.state === "queued" || t.state === "running")),
        [],
    );

    // --- Session start / end -----------------------------------------------

    // Runs once per session: every dependency is stable (useCallback over
    // stable values), so it never re-runs and pauses transfers by accident.
    useEffect(() => {
        const life = new AbortController();
        lifetime.current = life;
        const ctls = controllers.current;

        // Resume what an earlier session left unfinished (§3.4, §7).
        (async () => {
            const host = await loadHost();
            if (life.signal.aborted) return;

            for (const record of await listJobRecords(host.deviceId)) {
                const id = newTransferId();
                add({ id, kind: "move", label: record.label, state: "running", bytes: 0, total: 0, detail: "Checking…" });
                pollJob(id, record);
            }

            let hostUploads: { id: string }[];
            try {
                hostUploads = await listUploads(host);
            } catch {
                return; // no upload permission, or offline: nothing to resume now
            }
            if (life.signal.aborted) return;
            const records = await listUploadRecords(host.deviceId);
            const fileExists = (uri: string) => {
                try {
                    return new File(uri).exists;
                } catch {
                    return false;
                }
            };
            for (const hu of hostUploads) {
                const record = records.find((r) => r.uploadId === hu.id);
                if (record && fileExists(record.localUri)) {
                    queueUpload(record.localUri, { shareId: record.shareId, path: record.path, name: record.name }, record);
                } else {
                    // Can't match it to a file on this phone: cancel it so it
                    // doesn't use up one of the 4 unfinished-upload slots.
                    await cancelUpload(host, hu.id).catch(() => {});
                    if (record) await removeUploadRecord(record.uploadId);
                }
            }
            // Saved uploads the host no longer has (expired): start them again.
            for (const record of records.filter((r) => !hostUploads.some((hu) => hu.id === r.uploadId))) {
                if (fileExists(record.localUri)) {
                    queueUpload(record.localUri, { shareId: record.shareId, path: record.path, name: record.name }, record);
                } else {
                    await removeUploadRecord(record.uploadId);
                }
            }
        })().catch(() => {
            // Offline at session start: nothing to resume now.
        });

        return () => {
            // Leaving the session: pause everything (see top of file).
            life.abort();
            uploadQueue.clear();
            downloadQueue.clear();
            ctls.forEach((c) => c.abort.abort());
        };
    }, [loadHost, add, pollJob, queueUpload, uploadQueue, downloadQueue]);

    const value = useMemo<TransfersValue>(
        () => ({
            transfers,
            activeCount: transfers.filter((t) => t.state === "queued" || t.state === "running").length,
            uploadFiles,
            download,
            open,
            trackMove,
            cancel,
            clearFinished,
            share,
        }),
        [transfers, uploadFiles, download, open, trackMove, cancel, clearFinished, share],
    );

    return <TransfersContext.Provider value={value}>{children}</TransfersContext.Provider>;
}
