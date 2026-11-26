// File browser for a paired host (mobile_app_reqs.md §9, phase6_above_reqs.md).
// Tap a folder to open it, tap a file to preview it (filePrev.tsx),
// long-press for options (download, rename, move, delete, info).
//
// Route: /session/browse?id=<deviceId>&share=<shareId>&path=<folder path>&title=<header title>
//  - id:    the host's deviceId (which saved host to talk to)
//  - share: missing → this screen lists the host's shares
//  - path:  folder inside the share, default "/"
//  - title: header title (share or folder name), so it shows before loading
//
// Opening a folder pushes this same route with new params onto the session's
// own stack (session/browse/_layout.tsx), so the back button / swipe goes up one
// folder and each level keeps its own scroll position and data. Each screen
// reports itself to the session history on focus, for the bottom bar's
// back / forward buttons.
//
// Live updates: when the host says this folder changed (api/events.ts), or
// this phone changed it, the screen re-fetches quietly, keeping the rows
// already scrolled through. If the folder no longer exists, it goes up a level.

import { router, useFocusEffect, useLocalSearchParams, useNavigation } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, FlatList, RefreshControl, StyleSheet, TouchableOpacity, View } from "react-native";
import { Text } from "../../../components/themed";
import { hostDisplayName, type HostRecord } from "../../../../data/hosts";
import { DeviceRemovedError } from "../../../api/auth";
import { ApiError, ConnectionError, isAborted } from "../../../api/client";
import { forgetHost } from "../../../api/devices";
import { listFolder, PAGE_SIZE, type FileEntry as Entry, type Share } from "../../../api/files";
import { useBrowseBarInset } from "../../../components/browseBar";
import FileEntry, { type FileOptionKey } from "../../../components/fileEntry";
import { useFileActions } from "../../../hooks/file-actions";
import { useFolderChanged } from "../../../hooks/folder-events";
import { useFontSize } from "../../../hooks/font-size";
import { isHiddenName, useHiddenFiles } from "../../../hooks/hidden-files";
import { useSessionHistory } from "../../../hooks/session-history";
import { useSessionInfo } from "../../../hooks/session-info";
import { useThemedStyles, type Colors } from "../../../theme/colors";

type Params = { id: string; share?: string; path?: string; title?: string };

/** A row on screen: either a share (at the top level) or a folder entry. */
type Row =
    | { kind: "share"; share: Share }
    | { kind: "entry"; entry: Entry };

type LoadError = { message: string; removed: boolean };

function describeError(e: unknown): LoadError {
    if (e instanceof DeviceRemovedError) return { message: e.message, removed: true };
    if (e instanceof ConnectionError) return { message: e.message, removed: false };
    if (e instanceof ApiError) {
        switch (e.status) {
            case 403: return { message: "This phone isn't allowed to browse files on this host.", removed: false };
            case 404: return { message: "This folder no longer exists on the host.", removed: false };
            case 409: return { message: "This folder has too many items to show.", removed: false };
            case 429: return { message: "Too many requests. Wait a minute and try again.", removed: false };
            case 503: return { message: "This share's folder is missing on the host (e.g. an unplugged drive).", removed: false };
        }
    }
    return { message: (e as Error).message || "Something went wrong.", removed: false };
}

export default function FileBrowser() {
    const styles = useThemedStyles(makeStyles);
    const { id, share, path = "/", title } = useLocalSearchParams<Params>();
    const navigation = useNavigation();
    const font_size = useFontSize();
    const { visit, current, searchQuery } = useSessionHistory();
    const { hideHidden } = useHiddenFiles();
    const info = useSessionInfo();
    const actions = useFileActions();
    const barInset = useBrowseBarInset();

    const [host, setHost] = useState<HostRecord | null>(null);
    const [rows, setRows] = useState<Row[]>([]);
    const [total, setTotal] = useState(0);
    const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);
    const [loadingMore, setLoadingMore] = useState(false);
    const [error, setError] = useState<LoadError | null>(null);
    /** The folder was deleted, moved or renamed on the host: leave it when shown. */
    const [gone, setGone] = useState(false);

    // Ignore results from a load that a newer load (refresh/retry) replaced.
    const loadId = useRef(0);

    const isShareList = !share;

    // The bottom bar's search filters this folder by name, but only while this
    // is the folder being searched (screens behind it in the stack are unaffected).
    const isCurrent = !!current && (current.share ?? "") === (share ?? "") && (!share || (current.path ?? "/") === path);
    const query = isCurrent ? searchQuery.trim().toLowerCase() : "";
    // On exFAT/FAT drives macOS adds hidden "._name" companions next to files;
    // hide "._x" when "x" is in the same folder (phase6_above_reqs.md §11.8).
    const names = new Set(rows.map((row) => (row.kind === "entry" ? row.entry.name : "")));
    // "Hide Hidden Files" (bar menu) also hides every name starting with ".".
    const shownRows = rows.filter((row) => {
        if (row.kind !== "entry") return true;
        const name = row.entry.name;
        if (hideHidden && isHiddenName(name)) return false;
        return !(name.startsWith("._") && names.has(name.slice(2)));
    });
    const visibleRows = query
        ? shownRows.filter((row) => (row.kind === "share" ? row.share.name : row.entry.name).toLowerCase().includes(query))
        : shownRows;

    useLayoutEffect(() => {
        navigation.setOptions({
            title: title ?? (host ? hostDisplayName(host) : ""),
        });
    }, [navigation, title, host]);

    // Tell the session history where we are whenever this screen is shown
    // (opened, or returned to by back / swipe / Home).
    useFocusEffect(
        useCallback(() => {
            visit({ share, path: share ? path : undefined, title });
        }, [visit, share, path, title]),
    );

    /** Fetches the shares (top level) or the first page of the folder. */
    const fetchFirstPage = useCallback(
        async (signal: AbortSignal, limit = PAGE_SIZE): Promise<{ record: HostRecord; rows: Row[]; total: number }> => {
            if (isShareList) {
                // Also refreshes permissions and the shares' writable flags for the session.
                const snapshot = await info.refresh();
                if (!snapshot.permissions.includes("browse")) throw new ApiError(403, "forbidden", "forbidden");
                return {
                    record: snapshot.host,
                    rows: snapshot.shares.map((s): Row => ({ kind: "share", share: s })),
                    total: snapshot.shares.length,
                };
            }
            const record = await info.loadHost();
            // Permissions/writable flags, if this session hasn't loaded them yet.
            if (info.shares.length === 0) info.refresh().catch(() => {});
            const page = await listFolder(record, share, { path, offset: 0, limit, signal });
            return { record, rows: page.entries.map((e) => ({ kind: "entry", entry: e })), total: page.total };
        },
        [info, isShareList, share, path],
    );

    // The folder request in flight, cancelled when the user leaves (§9: the
    // host stops reading the folder when the connection closes).
    const inFlight = useRef<AbortController | null>(null);
    useEffect(() => () => inFlight.current?.abort(), []);

    // How many rows are loaded, for live refreshes (read in callbacks only).
    const loadedCount = useRef(0);
    useEffect(() => {
        loadedCount.current = rows.length;
    }, [rows]);

    /**
     * Runs a load; only the newest one is allowed to update the screen.
     * A newer load replaces a running one, so a change during a fetch still
     * ends with a fresh listing.
     *
     * live: a refresh because the folder changed. Once the folder has loaded,
     * it re-fetches as many rows as are already shown (so the scroll position
     * stays), keeps them on errors, and marks the folder gone on 404.
     */
    const runLoad = useCallback((live = false) => {
        const myLoad = ++loadId.current;
        inFlight.current?.abort();
        const controller = new AbortController();
        inFlight.current = controller;
        const quiet = live && loadedCount.current > 0;
        const limit = quiet ? Math.min(1000, Math.max(PAGE_SIZE, loadedCount.current)) : PAGE_SIZE;
        fetchFirstPage(controller.signal, limit)
            .then((result) => {
                if (myLoad !== loadId.current) return;
                setHost(result.record);
                setRows(result.rows);
                setTotal(result.total);
                setError(null);
            })
            .catch((e) => {
                if (myLoad !== loadId.current || isAborted(e)) return;
                if (live && e instanceof ApiError && e.status === 404 && !isShareList) setGone(true);
                else if (!quiet) setError(describeError(e));
            })
            .finally(() => {
                if (myLoad !== loadId.current) return;
                setLoading(false);
                setRefreshing(false);
            });
    }, [fetchFirstPage, isShareList]);

    // Load once per screen (a new folder is a new screen with new params).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    useEffect(() => runLoad(), [id, share, path]);

    // Reload when this folder changes: on the host (live updates), or by an
    // upload, move, rename or delete from this phone.
    useFolderChanged(share, path, () => runLoad(true));

    // A folder that's gone goes up a level, now if it's on screen, or when it
    // comes back on screen (a folder above it may be gone too, and follows).
    useEffect(() => {
        if (gone && navigation.isFocused() && navigation.canGoBack()) navigation.goBack();
    }, [gone, navigation]);
    useFocusEffect(
        useCallback(() => {
            if (gone && navigation.canGoBack()) navigation.goBack();
        }, [gone, navigation]),
    );

    // The share list isn't watched live: re-read it whenever it's shown again
    // (a share may have been removed or added meanwhile).
    const shownBefore = useRef(false);
    useFocusEffect(
        useCallback(() => {
            if (!isShareList) return;
            if (shownBefore.current) runLoad(true);
            shownBefore.current = true;
        }, [isShareList, runLoad]),
    );

    function retry() {
        setError(null);
        setLoading(true);
        runLoad();
    }

    function refresh() {
        setRefreshing(true);
        runLoad();
    }

    async function loadMore() {
        if (isShareList || !host || !share || loadingMore || loading || refreshing || rows.length >= total) return;
        const myLoad = loadId.current;
        const signal = inFlight.current?.signal;
        setLoadingMore(true);
        try {
            const page = await listFolder(host, share, { path, offset: rows.length, limit: PAGE_SIZE, signal });
            if (myLoad !== loadId.current) return;
            setRows((prev) => [...prev, ...page.entries.map((e): Row => ({ kind: "entry", entry: e }))]);
            setTotal(page.total);
        } catch (e) {
            if (myLoad === loadId.current && !isAborted(e)) setError(describeError(e));
        } finally {
            setLoadingMore(false);
        }
    }

    function openShare(s: Share) {
        router.push({ pathname: "/session/browse", params: { id, share: s.id, path: "/", title: s.name } });
    }

    function openFolder(entry: Entry) {
        router.push({ pathname: "/session/browse", params: { id, share: share!, path: entry.path, title: entry.name } });
    }

    /** Tap: folders open in place, files open in the preview (needs `read` to fetch them). */
    function openEntry(entry: Entry) {
        if (entry.type === "directory") openFolder(entry);
        else if (actions.isOptionEnabled("open", entry, share!)) previewFile(entry);
        else actions.showInfo(entry);
    }

    function previewFile(entry: Entry) {
        router.push({
            pathname: "/session/filePrev",
            params: {
                id,
                share: share!,
                fileId: entry.id,
                name: entry.name,
                path: entry.path,
                mime: entry.mime ?? "",
                size: entry.size !== undefined ? String(entry.size) : "",
                modified: entry.modified_ms !== undefined ? String(entry.modified_ms) : "",
                preview: entry.preview ? "1" : "",
            },
        });
    }

    /** The long-press menu (components/fileEntry.tsx). */
    function onEntryAction(entry: Entry, key: FileOptionKey) {
        switch (key) {
            case "open": return openEntry(entry);
            case "download": return actions.download(entry, share!);
            case "rename": return actions.rename(entry, share!);
            case "move": return actions.startMove(entry, share!);
            case "delete": return actions.remove(entry, share!);
            case "info": return actions.showInfo(entry);
            case "copy": return; // not available yet
        }
    }

    function confirmForget() {
        if (!host) return;
        Alert.alert(
            `Forget ${hostDisplayName(host)}?`,
            "This phone's key for the host is deleted. You'll need a new code from the host to pair again.",
            [
                { text: "Cancel", style: "cancel" },
                {
                    text: "Forget",
                    style: "destructive",
                    onPress: async () => {
                        await forgetHost(host);
                        router.dismissTo("/");
                    },
                },
            ],
        );
    }

    const header = (
        <View style={styles.pathBar}>
            <Text style={styles.pathText} numberOfLines={1} ellipsizeMode="head">
                {isShareList
                    ? host ? `${host.address}:${host.port}` : " "
                    : path}
            </Text>
        </View>
    );

    const forgetButton = host && (isShareList || error?.removed) ? (
        <TouchableOpacity style={styles.forget} onPress={confirmForget}>
            <Text style={[styles.destructive, { fontSize: font_size }]}>Forget this host</Text>
        </TouchableOpacity>
    ) : null;

    if (loading) {
        return (
            <View style={styles.center}>
                <ActivityIndicator />
            </View>
        );
    }

    if (error && rows.length === 0) {
        return (
            <View style={styles.center}>
                <Text style={[styles.error, { fontSize: font_size }]}>{error.message}</Text>
                {!error.removed && (
                    <TouchableOpacity style={styles.button} onPress={retry}>
                        <Text style={styles.buttonText}>Try again</Text>
                    </TouchableOpacity>
                )}
                {forgetButton}
            </View>
        );
    }

    return (
        <FlatList
            style={styles.list}
            data={visibleRows}
            keyExtractor={(row) => (row.kind === "share" ? row.share.id : row.entry.id)}
            renderItem={({ item }) =>
                item.kind === "share" ? (
                    <FileEntry name={item.share.name} type="directory" onPress={() => openShare(item.share)} />
                ) : (
                    <FileEntry
                        name={item.entry.name}
                        type={item.entry.type}
                        size={item.entry.size}
                        modifiedMs={item.entry.modified_ms}
                        mime={item.entry.mime}
                        onPress={() => openEntry(item.entry)}
                        onAction={(key) => onEntryAction(item.entry, key)}
                        isActionEnabled={(key) => actions.isOptionEnabled(key, item.entry, share!)}
                    />
                )
            }
            ListHeaderComponent={header}
            ListEmptyComponent={
                <Text style={[styles.empty, { fontSize: font_size }]}>
                    {query
                        ? `Nothing here matches “${searchQuery.trim()}”.`
                        : isShareList ? "This host isn't sharing any folders yet." : "This folder is empty."}
                </Text>
            }
            ListFooterComponent={
                <View style={styles.footer}>
                    {loadingMore && <ActivityIndicator />}
                    {error && <Text style={[styles.error, { fontSize: font_size }]}>{error.message}</Text>}
                    {!isShareList && rows.length > 0 && (
                        <Text style={styles.count}>
                            {query
                                ? `${visibleRows.length} of ${total} ${total === 1 ? "item" : "items"} match`
                                : `${total} ${total === 1 ? "item" : "items"}`}
                        </Text>
                    )}
                    {forgetButton}
                </View>
            }
            onEndReached={loadMore}
            onEndReachedThreshold={0.5}
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
            contentInsetAdjustmentBehavior="automatic"
            // Searching: tap a result without first dismissing the keyboard,
            // and scrolling the list hides the keyboard.
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            // Room to scroll the last rows above the floating bottom bar.
            contentContainerStyle={{ paddingBottom: barInset }}
        />
    );
}

const makeStyles = (c: Colors) => StyleSheet.create({
    list: {
        flex: 1,
        backgroundColor: c.background,
    },
    center: {
        flex: 1,
        justifyContent: "center",
        alignItems: "center",
        gap: 16,
        padding: 20,
        backgroundColor: c.background,
    },
    pathBar: {
        paddingHorizontal: 16,
        paddingVertical: 8,
        backgroundColor: c.secondaryBackground,
    },
    pathText: {
        color: c.textSecondary,
        fontFamily: "Menlo",
    },
    empty: {
        color: c.textSecondary,
        textAlign: "center",
        marginTop: 40,
    },
    footer: {
        alignItems: "center",
        gap: 12,
        paddingVertical: 20,
    },
    count: {
        color: c.textSecondary,
    },
    error: {
        color: c.destructive,
        textAlign: "center",
    },
    button: {
        backgroundColor: c.button,
        paddingHorizontal: 16,
        paddingVertical: 8,
        borderRadius: 5,
    },
    buttonText: {
        color: c.buttonText,
    },
    forget: {
        paddingVertical: 8,
    },
    destructive: {
        color: c.destructive,
    },
});
