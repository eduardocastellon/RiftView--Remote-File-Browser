// File preview: opened by tapping a file in the browser. Its own page in the
// session's outer stack, over the browse layout, so it has no bottom bar;
// the header's back button (or a swipe) returns to the folder.
//
// Route: /session/filePrev?id=<deviceId>&share=…&fileId=…&name=…&path=…&mime=…&size=…&modified=…&preview=1
//
// Host previews first (client_api_changes.txt §4.3): for images, RAW, PSD…
// marked "preview", the host's 2048 px picture IS the view; the original is
// downloaded only for Share, or zooming in past the preview's sharpness.
// If the host has no preview after all (415, failure), it downloads the
// original as before. Audio plays in the app's own player (audioPlayer.tsx),
// with the file's cover art, or the host's preview of it. Video plays in the
// app's own player too (videoPlayer.tsx: the phone's player, or VLC for MKV,
// AVI…). Videos and documents download the original, like any other file.
//
// There is one loading screen (spinner, "Loading… 42%", progress bar) for
// everything: the host's preview on its way, the original downloading, and
// the viewer getting ready (an image decoding, the player preparing, a
// document rendering). It stays up until the content is actually visible.
//
// The file is downloaded into a temporary folder first (the host only speaks
// pinned HTTPS, which the system players and viewers can't use directly), then
// shown with the matching previewer (components/preview/):
//   text & code · CSV/TSV tables · images · video · audio · 3D models ·
//   documents (PDF, Word, Excel, PowerPoint, Pages, Numbers, Keynote, RTF; iOS)
// Anything else, or a file the phone can't decode, gets its details plus
// "Open in another app" and "Download".
//
// The header is solid (content always starts below it) and gets out of the
// way while previewing: it hides when scrolling down through text, tables and
// documents (back on scrolling up), on a tap on an image (tap again to bring
// it back), and with the video player's controls (they fade out while a
// video plays; tap to bring both back) and in its fullscreen.

import { Image as ExpoImage } from "expo-image";
import { useLocalSearchParams, useNavigation } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Image, PixelRatio, StyleSheet, TouchableOpacity, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { isAborted } from "../../api/client";
import { downloadForOpening } from "../../api/downloads";
import type { FileEntry } from "../../api/files";
import { formatBytes, formatDate, iconFor } from "../../components/fileEntry";
import AudioPlayer from "../../components/preview/audioPlayer";
import ModelViewer from "../../components/preview/modelViewer";
import VideoPlayer from "../../components/preview/videoPlayer";
import { canPreviewHere, extensionOf, previewKind } from "../../components/preview/kind";
import {
    DocumentPreview,
    ImagePreview,
    readTextFile,
    TablePreview,
    TextPreview,
    type TextContent,
} from "../../components/preview/previewers";
import { Text } from "../../components/themed";
import { useFontSize } from "../../hooks/font-size";
import { useSessionInfo } from "../../hooks/session-info";
import { useTransfers } from "../../hooks/transfers";
import { usePreview } from "../../hooks/use-preview";
import { useColors, useIsDark, useThemedStyles, type Colors } from "../../theme/colors";

type Params = {
    id: string;
    share: string;
    fileId: string;
    name: string;
    path: string;
    mime?: string;
    size?: string;
    modified?: string;
    /** "1" when the host can probably make a preview. */
    preview?: string;
};

type State =
    | { phase: "downloading"; bytes: number; total: number }
    | { phase: "ready"; uri: string; text?: TextContent }
    /** No previewer for this file (or it failed): details + other ways to open it. */
    | { phase: "fallback"; uri?: string; reason: string };

/** Prose wraps; code keeps its lines and scrolls sideways. */
const WRAPPED_TEXT = new Set(["txt", "text", "md", "markdown", "mdx", "rst", "adoc", "log", "nfo", "srt", "vtt", "sub", "tex", ""]);

export default function FilePreview() {
    const styles = useThemedStyles(makeStyles);
    const c = useColors();
    const isDark = useIsDark();
    const params = useLocalSearchParams<Params>();
    const navigation = useNavigation();
    const font_size = useFontSize();
    const { loadHost, permissions } = useSessionInfo();
    const transfers = useTransfers();

    const entry: FileEntry = useMemo(
        () => ({
            id: params.fileId,
            name: params.name,
            type: "file",
            path: params.path,
            mime: params.mime || undefined,
            size: params.size ? Number(params.size) : undefined,
            modified_ms: params.modified ? Number(params.modified) : undefined,
            preview: params.preview === "1",
        }),
        [params.fileId, params.name, params.path, params.mime, params.size, params.modified, params.preview],
    );
    const kind = previewKind(entry.name, entry.mime);
    const supported = canPreviewHere(kind);
    const ext = extensionOf(entry.name);

    const [state, setState] = useState<State>(() =>
        supported
            ? { phase: "downloading", bytes: 0, total: entry.size ?? 0 }
            : { phase: "fallback", reason: "This kind of file can't be previewed here." },
    );
    const [wrap, setWrap] = useState(WRAPPED_TEXT.has(ext));
    const insets = useSafeAreaInsets();
    const window = useWindowDimensions();
    const canRead = permissions.length === 0 || permissions.includes("read");

    // --- Host previews ----------------------------------------------------------
    // previewFirst: the host's picture is what's shown (images; files the phone
    //   can't open itself, like RAW or PSD). The original only on demand.
    const previewFirst = !!entry.preview && (kind === "image" || kind === "none");
    const big = usePreview(entry, 2048, {
        active: previewFirst,
        shareId: params.share,
        urgent: true,
    });
    const cover = usePreview(entry, 1024, { active: kind === "audio", shareId: params.share, urgent: true });
    const [originalWanted, setOriginalWanted] = useState(false);
    /** The original couldn't be shown (e.g. a format the phone can't decode): stay on the preview. */
    const [originalBroken, setOriginalBroken] = useState(false);
    // Download the original: no preview-first, asked for, or no preview after all (415…).
    const original = !previewFirst || originalWanted || big.status === "none";
    const stillUri = big.uri;

    // Pixel size of the 2048 preview, to tell when zooming has gone past its sharpness.
    const previewPixels = useRef<{ width: number; height: number } | null>(null);
    const onZoom = useCallback(
        (scale: number) => {
            const px = previewPixels.current;
            // Smaller than 2048 = the original is that small too (never enlarged): nothing sharper to get.
            if (original || !px || Math.max(px.width, px.height) < 2048) return;
            const fitted = Math.min(window.width / px.width, window.height / px.height);
            if (fitted * scale * PixelRatio.get() > 1.1) setOriginalWanted(true);
        },
        [original, window.width, window.height],
    );

    // --- Header that hides while previewing ---------------------------------
    const [headerHidden, setHeaderHiddenState] = useState(false);
    // Mirror for the scroll handler, which runs many times a second.
    const hiddenRef = useRef(false);
    const setHeaderHidden = useCallback((hidden: boolean) => {
        if (hiddenRef.current === hidden) return;
        hiddenRef.current = hidden;
        setHeaderHiddenState(hidden);
    }, []);
    // Scroll position where the current direction started; hide/show once the
    // user has scrolled far enough that way (so small jitters don't flicker it).
    const scrollAnchor = useRef(0);
    const onScrollY = useCallback(
        (y: number) => {
            const SCROLL_DISTANCE = 24;
            if (y <= 8) {
                scrollAnchor.current = y;
                setHeaderHidden(false); // back at the top
            } else if (hiddenRef.current) {
                if (y > scrollAnchor.current) scrollAnchor.current = y; // still going down
                else if (scrollAnchor.current - y > SCROLL_DISTANCE) {
                    scrollAnchor.current = y;
                    setHeaderHidden(false); // scrolled up: show
                }
            } else {
                if (y < scrollAnchor.current) scrollAnchor.current = y; // still going up
                else if (y - scrollAnchor.current > SCROLL_DISTANCE) {
                    scrollAnchor.current = y;
                    setHeaderHidden(true); // scrolled down: hide
                }
            }
        },
        [setHeaderHidden],
    );
    const toggleHeader = useCallback(() => setHeaderHidden(!hiddenRef.current), [setHeaderHidden]);
    const [downloadQueued, setDownloadQueued] = useState(false);

    // The viewer has drawn the content. Until then the loading screen covers it,
    // so there's no blank/black gap after the download. Never reset: swapping
    // the preview for the original keeps the picture on screen.
    const [contentShown, setContentShown] = useState(false);
    const showContent = useCallback(() => setContentShown(true), []);

    // Download for previewing; cancelled if the preview is closed first.
    useEffect(() => {
        if (!supported || !original) return;
        const controller = new AbortController();
        (async () => {
            const host = await loadHost();
            const uri = await downloadForOpening({
                host,
                fileId: entry.id,
                name: entry.name,
                size: entry.size,
                signal: controller.signal,
                onProgress: ({ bytes, total }) => setState({ phase: "downloading", bytes, total }),
            });
            if (kind === "text" || kind === "table") {
                const text = readTextFile(uri);
                if (text.binary) {
                    setState({ phase: "fallback", uri, reason: "This doesn't look like a text file." });
                    return;
                }
                setState({ phase: "ready", uri, text });
            } else {
                setState({ phase: "ready", uri });
            }
        })().catch((e) => {
            if (!isAborted(e)) setState({ phase: "fallback", reason: (e as Error).message || "The file couldn't be downloaded." });
        });
        return () => controller.abort();
    }, [supported, original, kind, entry, loadHost]);

    const uri = state.phase === "ready" || state.phase === "fallback" ? state.uri : undefined;

    // Images: one viewer for thumbnail → 2048 preview → original, so zoom survives the swaps.
    const originalImage = kind === "image" && state.phase === "ready" && !originalBroken ? state.uri : null;
    const imageUri = kind === "image" ? (originalImage ?? (previewFirst ? stillUri : null)) : null;
    // RAW/PSD…: the preview is their view.
    const showStill = !imageUri && previewFirst && kind === "none" && !original && !!stillUri;
    const showingPreview = !!imageUri || showStill;

    // Text and tables draw at once; the others say when they're ready.
    const visible = contentShown || kind === "text" || kind === "table";
    // Safety net: never keep the loading screen over content whose viewer
    // didn't report back (e.g. a document without a load event).
    const contentMounted = (state.phase === "ready" || showingPreview) && !visible;
    useEffect(() => {
        if (!contentMounted) return;
        const timer = setTimeout(showContent, 8000);
        return () => clearTimeout(timer);
    }, [contentMounted, showContent]);

    const dark = kind === "image" || kind === "video";
    const darkNow = dark && visible && (state.phase === "ready" || showingPreview);
    // Only hide it over an actual preview, never while loading or on the fallback screen.
    const hideHeader = headerHidden && visible && (state.phase === "ready" || showingPreview);

    useLayoutEffect(() => {
        // Share works before the original is here: it's downloaded first (Transfers).
        const shareAction = uri
            ? () => transfers.share(uri)
            : previewFirst && canRead
              ? () => transfers.open(entry, params.share)
              : null;
        navigation.setOptions({
            title: entry.name,
            headerShown: !hideHeader,
            // Solid header: the preview is laid out below it, never underneath.
            headerTransparent: false,
            // Black over photos and video; the app's theme otherwise (audio too).
            headerStyle: { backgroundColor: darkNow ? "black" : c.background },
            headerTintColor: darkNow ? "white" : c.tint,
            headerTitleStyle: { color: darkNow ? "white" : c.text },
            headerRight: () => (
                <View style={styles.headerRight}>
                    {state.phase === "ready" && kind === "text" && (
                        <TouchableOpacity onPress={() => setWrap((w) => !w)} hitSlop={8} accessibilityRole="button">
                            <Text style={[styles.headerButton, { fontSize: font_size }]}>{wrap ? "No wrap" : "Wrap"}</Text>
                        </TouchableOpacity>
                    )}
                    {shareAction && (
                        <TouchableOpacity onPress={shareAction} hitSlop={8} accessibilityRole="button">
                            <Text style={[styles.headerButton, { fontSize: font_size }]}>Share</Text>
                        </TouchableOpacity>
                    )}
                </View>
            ),
        });
    }, [navigation, entry, font_size, state.phase, kind, wrap, uri, previewFirst, canRead, transfers, params.share, hideHeader, darkNow, c, styles]);

    /** A previewer couldn't show the file (e.g. MKV on iPhone): offer the alternatives. */
    const failed = (reason: string) => setState({ phase: "fallback", uri, reason });

    const progress =
        state.phase === "downloading" && state.total > 0 ? `${Math.floor((state.bytes / state.total) * 100)}%` : "";

    /**
     * The loading screen: on its own, or (overlay) over a viewer that's still
     * getting ready, showing the finished download so it doesn't jump.
     */
    function loadingScreen(overlay = false) {
        const bytes =
            state.phase === "downloading"
                ? { done: state.bytes, total: state.total }
                : state.phase === "ready" && original && entry.size
                  ? { done: entry.size, total: entry.size }
                  : null;
        const pct = bytes && bytes.total > 0 ? Math.floor((bytes.done / bytes.total) * 100) : null;
        return (
            <View style={[styles.center, overlay && styles.overlay]}>
                <ActivityIndicator />
                <Text style={[styles.muted, { fontSize: font_size }]}>
                    {pct !== null ? `Loading… ${pct}%` : "Loading…"}
                </Text>
                {bytes && bytes.total > 0 && (
                    <>
                        <View style={styles.track}>
                            <View style={[styles.fill, { width: `${Math.min(100, pct ?? 0)}%` }]} />
                        </View>
                        <Text style={styles.muted}>
                            {formatBytes(bytes.done)} of {formatBytes(bytes.total)}
                        </Text>
                    </>
                )}
            </View>
        );
    }

    if (imageUri) {
        const showingOriginal = imageUri === originalImage;
        return (
            <View style={[styles.page, styles.darkPage]}>
                <StatusBar hidden={hideHeader} style="light" animated />
                <ImagePreview
                    uri={imageUri}
                    placeholderUri={showingOriginal ? big.uri : null}
                    onTap={toggleHeader}
                    onZoom={onZoom}
                    onLoadSize={(width, height) => {
                        if (imageUri === big.uri) previewPixels.current = { width, height };
                        showContent();
                    }}
                    onError={() => {
                        if (showingOriginal && big.uri) setOriginalBroken(true); // keep the preview
                        else if (showingOriginal) failed("This image format can't be shown on this phone.");
                        else setOriginalWanted(true); // the preview didn't decode: try the original
                    }}
                />
                {visible && originalWanted && state.phase === "downloading" && (
                    <View style={styles.pill} pointerEvents="none">
                        <ActivityIndicator color="white" size="small" />
                        <Text style={styles.pillText}>Loading full resolution… {progress}</Text>
                    </View>
                )}
                {!visible && loadingScreen(true)}
            </View>
        );
    }

    if (showStill) {
        return (
            <View style={[styles.page, styles.stillPage]}>
                <StatusBar hidden={hideHeader} style={isDark ? "light" : "dark"} animated />
                <ExpoImage source={{ uri: stillUri }} style={styles.still} contentFit="contain" onLoad={showContent} />
                {!visible && loadingScreen(true)}
            </View>
        );
    }

    // Waiting for the host's preview (no byte count yet), or the original downloading.
    const waitingForPreview = previewFirst && !original && !stillUri;
    if (waitingForPreview || state.phase === "downloading") return loadingScreen();

    if (state.phase === "fallback") {
        const canRead = permissions.includes("read");
        return (
            <View style={styles.center}>
                {stillUri ? (
                    <ExpoImage source={{ uri: stillUri }} style={styles.fallbackStill} contentFit="contain" />
                ) : (
                    <Image source={iconFor("file", entry.name, entry.mime)} style={styles.bigIcon} />
                )}
                <Text style={[styles.name, { fontSize: font_size + 2 }]} numberOfLines={3}>
                    {entry.name}
                </Text>
                <Text style={styles.muted}>
                    {[entry.size !== undefined ? formatBytes(entry.size) : null, entry.mime, entry.modified_ms !== undefined ? formatDate(entry.modified_ms) : null]
                        .filter(Boolean)
                        .join(" · ")}
                </Text>
                <Text style={[styles.muted, styles.reason]}>{state.reason}</Text>
                <TouchableOpacity
                    style={[styles.button, !canRead && styles.disabled]}
                    disabled={!canRead}
                    onPress={() => (uri ? transfers.share(uri) : transfers.open(entry, params.share))}
                    accessibilityRole="button"
                >
                    <Text style={[styles.buttonText, { fontSize: font_size }]}>Open in another app</Text>
                </TouchableOpacity>
                <TouchableOpacity
                    style={[styles.buttonSecondary, (!canRead || downloadQueued) && styles.disabled]}
                    disabled={!canRead || downloadQueued}
                    onPress={() => {
                        transfers.download(entry, params.share);
                        setDownloadQueued(true);
                    }}
                    accessibilityRole="button"
                >
                    <Text style={[styles.buttonSecondaryText, { fontSize: font_size }]}>
                        {downloadQueued ? "Downloading — see Transfers" : "Download to Files"}
                    </Text>
                </TouchableOpacity>
            </View>
        );
    }

    return (
        <View
            style={[
                styles.page,
                dark && styles.darkPage,
                // Header hidden: keep text clear of the status bar / notch.
                hideHeader && !dark && { paddingTop: insets.top },
            ]}
        >
            <StatusBar hidden={hideHeader} style={dark || isDark ? "light" : "dark"} animated />
            {kind === "text" && <TextPreview content={state.text!} wrap={wrap} onScrollY={onScrollY} />}
            {kind === "table" && (
                <TablePreview content={state.text!} delimiter={ext === "tsv" || ext === "tab" ? "\t" : ","} onScrollY={onScrollY} />
            )}
            {kind === "image" && (
                <ImagePreview
                    uri={state.uri}
                    onTap={toggleHeader}
                    onLoadSize={showContent}
                    onError={() => failed("This image format can't be shown on this phone.")}
                />
            )}
            {kind === "video" && (
                <VideoPlayer
                    uri={state.uri}
                    fileName={entry.name}
                    onError={failed}
                    onHeaderHiddenChange={setHeaderHidden}
                    onReady={showContent}
                />
            )}
            {kind === "audio" && (
                <AudioPlayer
                    uri={state.uri}
                    fileName={entry.name}
                    fallbackArtworkUri={cover.uri}
                    onError={failed}
                    onReady={showContent}
                />
            )}
            {kind === "model" && (
                <ModelViewer uri={state.uri} fileName={entry.name} onError={failed} onReady={showContent} />
            )}
            {kind === "document" && (
                <DocumentPreview uri={state.uri} onError={failed} onScrollY={onScrollY} onReady={showContent} />
            )}
            {!visible && loadingScreen(true)}
        </View>
    );
}

const makeStyles = (c: Colors) => StyleSheet.create({
    page: {
        flex: 1,
        backgroundColor: c.background,
    },
    darkPage: {
        backgroundColor: "black",
    },
    center: {
        flex: 1,
        justifyContent: "center",
        alignItems: "center",
        gap: 14,
        padding: 24,
        backgroundColor: c.background,
    },
    muted: {
        color: c.textSecondary,
        textAlign: "center",
    },
    reason: {
        marginBottom: 8,
    },
    name: {
        fontWeight: "600",
        textAlign: "center",
    },
    bigIcon: {
        width: 72,
        height: 72,
    },
    track: {
        width: "70%",
        height: 4,
        borderRadius: 2,
        backgroundColor: c.hairline,
        overflow: "hidden",
    },
    fill: {
        height: "100%",
        backgroundColor: c.tint,
    },
    headerRight: {
        flexDirection: "row",
        gap: 16,
    },
    headerButton: {
        color: c.tint,
    },
    button: {
        minWidth: 220,
        alignItems: "center",
        backgroundColor: c.button,
        paddingHorizontal: 20,
        paddingVertical: 12,
        borderRadius: 8,
    },
    buttonText: {
        color: c.buttonText,
    },
    buttonSecondary: {
        minWidth: 220,
        alignItems: "center",
        paddingHorizontal: 20,
        paddingVertical: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: c.separator,
    },
    buttonSecondaryText: {
        color: c.text,
    },
    disabled: {
        opacity: 0.4,
    },
    // The loading screen over a viewer that's still getting ready.
    overlay: {
        ...StyleSheet.absoluteFill,
    },
    stillPage: {
        backgroundColor: c.secondaryBackground,
    },
    still: {
        flex: 1,
    },
    fallbackStill: {
        width: "80%",
        height: 220,
    },
    pill: {
        position: "absolute",
        bottom: 32,
        alignSelf: "center",
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: 18,
        backgroundColor: "rgba(0,0,0,0.65)",
    },
    pillText: {
        color: "white",
    },
});
