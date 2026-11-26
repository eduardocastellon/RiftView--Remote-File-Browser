// What the user can do to files and folders in a session, in one place, so
// the long-press menu, the bottom bar and the folder screen share the same
// behaviour (phase6_above_reqs.md §3–8):
//
//   open · download · rename · move (cut, browse, "Move here") · delete · info
//   new folder · upload from Photos / Files
//
// Actions are offered only when this phone has the permission AND the share
// is writable (§1). After a change, the affected folders reload.

import * as DocumentPicker from "expo-document-picker";
import { Directory, File, Paths } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { Alert } from "react-native";
import { hostDisplayName } from "../../data/hosts";
import { ApiError, ConnectionError } from "../api/client";
import {
    createFolder,
    deleteItem,
    moveItem,
    renameItem,
    validateName,
    type FileEntry,
} from "../api/files";
import TextPrompt, { type TextPromptOptions } from "../components/text-prompt";
import { formatBytes, formatDate, type FileOptionKey } from "../components/fileEntry";
import { folderChanged, parentFolder } from "./folder-events";
import { useSessionHistory } from "./session-history";
import { useSessionInfo } from "./session-info";
import { useTransfers, type PickedFile } from "./transfers";

/** An item "cut" for moving; the bar shows "Move here" while this is set. */
export type MoveClipboard = { entry: FileEntry; shareId: string };

type FileActionsValue = {
    // Long-press menu
    isOptionEnabled: (key: FileOptionKey, entry: FileEntry, shareId: string) => boolean;
    open: (entry: FileEntry, shareId: string) => void;
    download: (entry: FileEntry, shareId: string) => void;
    rename: (entry: FileEntry, shareId: string) => void;
    startMove: (entry: FileEntry, shareId: string) => void;
    remove: (entry: FileEntry, shareId: string) => void;
    showInfo: (entry: FileEntry) => void;

    // Move (cut and paste)
    clipboard: MoveClipboard | null;
    cancelMove: () => void;
    /** Why "Move here" isn't possible in the current folder, or null if it is. */
    moveHereProblem: string | null;
    moveHere: () => void;

    // Current folder (bar menu)
    canUploadHere: boolean;
    canCreateFolderHere: boolean;
    newFolder: () => void;
    /** An empty file with the name the user types (sent as a 0-byte upload). */
    newFile: () => void;
    /** Asks Photos & Videos or Files, then uploads the picks here. */
    chooseUpload: () => void;
    uploadFromPhotos: () => void;
    uploadFromFiles: () => void;
};

const FileActionsContext = createContext<FileActionsValue | null>(null);

export function useFileActions(): FileActionsValue {
    const value = useContext(FileActionsContext);
    if (!value) throw new Error("useFileActions must be used inside a session (FileActionsProvider).");
    return value;
}

/** "photo.jpg" from a picked asset, inventing one if the picker gave none. */
function pickedName(name: string | null | undefined, uri: string, fallbackPrefix: string): string {
    if (name) return name;
    const ext = uri.match(/\.([A-Za-z0-9]{1,8})(?:\?|$)/)?.[1] ?? "";
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    return `${fallbackPrefix}_${stamp}${ext ? `.${ext}` : ""}`;
}

export function FileActionsProvider({ children }: { children: ReactNode }) {
    const info = useSessionInfo();
    const transfers = useTransfers();
    const { current } = useSessionHistory();
    const [clipboard, setClipboard] = useState<MoveClipboard | null>(null);
    const [prompt, setPrompt] = useState<(TextPromptOptions & { resolve: (v: string | null) => void }) | null>(null);

    // The folder on screen: only inside a share (not the share list).
    const hereShare = current?.share;
    const herePath = current?.path ?? "/";
    const here = useMemo(() => (hereShare ? { shareId: hereShare, path: herePath } : null), [hereShare, herePath]);

    const ask = useCallback(
        (opts: TextPromptOptions) => new Promise<string | null>((resolve) => setPrompt({ ...opts, resolve })),
        [],
    );

    /** Shows a readable error for a failed change (§10, §11). */
    const reportError = useCallback(
        (title: string, e: unknown, shareId?: string, folder?: string) => {
            let message = (e as Error).message || "Something went wrong.";
            if (e instanceof ApiError) {
                switch (e.status) {
                    case 409:
                        message = e.message.toLowerCase().includes("trash")
                            ? e.message // delete: "couldn't move it to the Trash; nothing was deleted"
                            : "Something with that name already exists there. Nothing was changed.";
                        break;
                    case 403:
                        message = "This isn't allowed. The share may have been made read-only, or this phone's permissions changed.";
                        info.refresh().catch(() => {}); // the writable flag can change any time
                        break;
                    case 404:
                        message = "It was moved or deleted on the host.";
                        if (shareId && folder) folderChanged(shareId, folder);
                        break;
                    case 429:
                        message = "The host is busy. Try again in a moment.";
                        break;
                }
            } else if (e instanceof ConnectionError) {
                message = e.message;
            }
            Alert.alert(title, message);
        },
        [info],
    );

    // --- Long-press menu ---------------------------------------------------

    const isOptionEnabled = useCallback(
        (key: FileOptionKey, entry: FileEntry, shareId: string) => {
            switch (key) {
                case "open":
                    return entry.type === "directory" || info.permissions.includes("read");
                case "download":
                    return entry.type === "file" && info.permissions.includes("read");
                case "rename":
                    return info.can("rename", shareId);
                case "move":
                    return info.can("move", shareId);
                case "delete":
                    return info.can("delete", shareId);
                case "info":
                    return true;
                case "copy":
                    return false; // the host has no copy endpoint yet
            }
        },
        [info],
    );

    const open = useCallback((entry: FileEntry, shareId: string) => transfers.open(entry, shareId), [transfers]);
    const download = useCallback((entry: FileEntry, shareId: string) => transfers.download(entry, shareId), [transfers]);

    const rename = useCallback(
        async (entry: FileEntry, shareId: string) => {
            const name = await ask({
                title: entry.type === "directory" ? "Rename folder" : "Rename file",
                initialValue: entry.name,
                confirmLabel: "Rename",
                validate: validateName,
                selectBaseName: entry.type === "file",
            });
            if (name === null || name === entry.name) return;
            const folder = parentFolder(entry.path);
            try {
                await renameItem(await info.loadHost(), entry.id, name);
                folderChanged(shareId, folder);
            } catch (e) {
                reportError(`Couldn't rename “${entry.name}”`, e, shareId, folder);
            }
        },
        [ask, info, reportError],
    );

    const startMove = useCallback((entry: FileEntry, shareId: string) => setClipboard({ entry, shareId }), []);
    const cancelMove = useCallback(() => setClipboard(null), []);

    const remove = useCallback(
        (entry: FileEntry, shareId: string) => {
            const hostName = info.host ? hostDisplayName(info.host) : "the host";
            const isFolder = entry.type === "directory";
            // §8: you can't know beforehand whether the host's disk has a Trash,
            // so the wording stays true if the delete turns out permanent.
            Alert.alert(
                `Delete “${entry.name}”?`,
                (isFolder ? "This folder and everything in it will be deleted from " : "This file will be deleted from ") +
                    `${hostName}. It usually goes to the Trash there, but on some drives it's deleted permanently.`,
                [
                    { text: "Cancel", style: "cancel" },
                    {
                        text: "Delete",
                        style: "destructive",
                        onPress: async () => {
                            const folder = parentFolder(entry.path);
                            try {
                                const { deleted } = await deleteItem(await info.loadHost(), entry.id);
                                folderChanged(shareId, folder);
                                Alert.alert(
                                    deleted === "trash" ? `Moved to the Trash on ${hostName}` : "Deleted permanently",
                                    deleted === "trash"
                                        ? `“${entry.name}” can be restored from the Trash on ${hostName}.`
                                        : `That drive has no Trash, so “${entry.name}” is gone for good.`,
                                );
                            } catch (e) {
                                reportError(`Couldn't delete “${entry.name}”`, e, shareId, folder);
                            }
                        },
                    },
                ],
            );
        },
        [info, reportError],
    );

    const showInfo = useCallback((entry: FileEntry) => {
        const lines = [
            `Kind: ${entry.type === "directory" ? "Folder" : (entry.mime ?? "File")}`,
            entry.size !== undefined ? `Size: ${formatBytes(entry.size)}` : null,
            entry.modified_ms !== undefined ? `Modified: ${formatDate(entry.modified_ms)}` : null,
            `Location: ${entry.path}`,
        ].filter(Boolean);
        Alert.alert(entry.name, lines.join("\n"));
    }, []);

    // --- Move here ---------------------------------------------------------

    let moveHereProblem: string | null = null;
    if (clipboard) {
        const { entry, shareId } = clipboard;
        if (!here) moveHereProblem = "Open a folder to move it into";
        else if (here.shareId === shareId && parentFolder(entry.path) === here.path) moveHereProblem = "It's already here";
        else if (
            entry.type === "directory" &&
            here.shareId === shareId &&
            (here.path === entry.path || here.path.startsWith(`${entry.path}/`))
        )
            moveHereProblem = "A folder can't go inside itself";
        else if (!info.can("move", shareId) || !info.can("move", here.shareId)) moveHereProblem = "This share is read-only";
    }

    const moveHere = useCallback(async () => {
        if (!clipboard || !here || moveHereProblem) return;
        const { entry, shareId } = clipboard;
        const sourceFolder = parentFolder(entry.path);
        try {
            const result = await moveItem(await info.loadHost(), entry.id, shareId, here.shareId, here.path);
            setClipboard(null);
            if (result.kind === "done") {
                folderChanged(shareId, sourceFolder);
                folderChanged(here.shareId, here.path);
            } else {
                // Another disk: the host copies in the background (§7).
                transfers.trackMove(result.job, {
                    label: entry.name,
                    sourceShareId: shareId,
                    sourceFolder,
                    destShareId: here.shareId,
                    destFolder: here.path,
                });
            }
        } catch (e) {
            if (e instanceof ApiError && e.status === 400) {
                Alert.alert(`Couldn't move “${entry.name}”`, e.message);
                return;
            }
            reportError(`Couldn't move “${entry.name}”`, e, shareId, sourceFolder);
        }
    }, [clipboard, here, moveHereProblem, info, transfers, reportError]);

    // --- Current folder ----------------------------------------------------

    const canUploadHere = !!here && info.can("upload", here.shareId);
    const canCreateFolderHere = !!here && info.can("newFolder", here.shareId);

    const newFolder = useCallback(async () => {
        if (!here) return;
        const name = await ask({
            title: "New folder",
            placeholder: "Folder name",
            confirmLabel: "Create",
            validate: validateName,
        });
        if (name === null) return;
        try {
            await createFolder(await info.loadHost(), here.shareId, here.path, name);
            folderChanged(here.shareId, here.path);
        } catch (e) {
            reportError(`Couldn't create “${name}”`, e, here.shareId, here.path);
        }
    }, [here, ask, info, reportError]);

    const upload = useCallback(
        (files: PickedFile[]) => {
            if (!here || files.length === 0) return;
            transfers.uploadFiles(files, { shareId: here.shareId, path: here.path });
        },
        [here, transfers],
    );

    const newFile = useCallback(async () => {
        if (!here) return;
        const name = await ask({
            title: "New file",
            message: "The extension sets the type, e.g. notes.txt, README.md, main.c",
            placeholder: "File name",
            confirmLabel: "Create",
            validate: validateName,
            selectBaseName: true,
        });
        if (name === null) return;
        // The host has no "create file" call, but it accepts empty uploads (§3.2:
        // size 0 is allowed). If the name is taken it saves "name (1).ext".
        try {
            const dir = new Directory(Paths.cache, "New files", String(Date.now()));
            dir.create({ intermediates: true, idempotent: true });
            const file = new File(dir, name);
            file.create();
            upload([{ uri: file.uri, name }]);
        } catch (e) {
            reportError(`Couldn't create “${name}”`, e);
        }
    }, [here, ask, upload, reportError]);

    const uploadFromPhotos = useCallback(async () => {
        const result = await ImagePicker.launchImageLibraryAsync({
            mediaTypes: ["images", "videos"],
            allowsMultipleSelection: true,
            quality: 1,
            // Keep the original format (e.g. HEIC) instead of converting.
            preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Current,
        });
        if (result.canceled) return;
        upload(result.assets.map((a) => ({ uri: a.uri, name: pickedName(a.fileName, a.uri, a.type === "video" ? "VID" : "IMG") })));
    }, [upload]);

    const uploadFromFiles = useCallback(async () => {
        const result = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
        if (result.canceled) return;
        upload(result.assets.map((a) => ({ uri: a.uri, name: pickedName(a.name, a.uri, "File") })));
    }, [upload]);

    const chooseUpload = useCallback(() => {
        Alert.alert("Upload to this folder", undefined, [
            { text: "Photos & Videos", onPress: uploadFromPhotos },
            { text: "Files", onPress: uploadFromFiles },
            { text: "Cancel", style: "cancel" },
        ]);
    }, [uploadFromPhotos, uploadFromFiles]);

    const value = useMemo<FileActionsValue>(
        () => ({
            isOptionEnabled,
            open,
            download,
            rename,
            startMove,
            remove,
            showInfo,
            clipboard,
            cancelMove,
            moveHereProblem,
            moveHere,
            canUploadHere,
            canCreateFolderHere,
            newFolder,
            newFile,
            chooseUpload,
            uploadFromPhotos,
            uploadFromFiles,
        }),
        [
            isOptionEnabled, open, download, rename, startMove, remove, showInfo, clipboard, cancelMove,
            moveHereProblem, moveHere, canUploadHere, canCreateFolderHere, newFolder, newFile, chooseUpload,
            uploadFromPhotos, uploadFromFiles,
        ],
    );

    return (
        <FileActionsContext.Provider value={value}>
            {children}
            {prompt && (
                <TextPrompt
                    {...prompt}
                    onSubmit={(v) => {
                        prompt.resolve(v);
                        setPrompt(null);
                    }}
                    onCancel={() => {
                        prompt.resolve(null);
                        setPrompt(null);
                    }}
                />
            )}
        </FileActionsContext.Provider>
    );
}
