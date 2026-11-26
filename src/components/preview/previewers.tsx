// The previewers used by app/session/filePrev.tsx. Each one shows a file
// that has already been downloaded to the phone (`uri` is a file:// URI).

import { useEventListener } from "expo";
import { File } from "expo-file-system";
import { Image } from "expo-image";
import { useVideoPlayer, VideoView } from "expo-video";
import { useEffect, useMemo } from "react";
import {
    FlatList,
    Platform,
    Pressable,
    ScrollView,
    StyleSheet,
    View,
    type NativeScrollEvent,
    type NativeSyntheticEvent,
} from "react-native";
import { Text } from "../themed";
import { WebView } from "react-native-webview";
import type { WebViewScrollEvent } from "react-native-webview/lib/WebViewTypes";
import { useFontSize } from "../../hooks/font-size";
import { formatBytes } from "../fileEntry";
import { useThemedStyles, type Colors } from "../../theme/colors";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

/** Text previews show at most this much of a file. */
const TEXT_LIMIT = 512 * 1024;
/** Table previews show at most this many rows / columns. */
const MAX_ROWS = 2000;
const MAX_COLS = 60;

// --- Reading text ------------------------------------------------------------

/** Decodes UTF-8, replacing invalid bytes and dropping a cut-off final character. */
function decodeUtf8(bytes: Uint8Array): string {
    let out = "";
    let i = 0;
    const chunk: number[] = [];
    const flush = () => {
        out += String.fromCodePoint(...chunk);
        chunk.length = 0;
    };
    while (i < bytes.length) {
        const b = bytes[i];
        let cp = 0xfffd;
        let len = 1;
        if (b < 0x80) cp = b;
        else if (b >= 0xc2 && b < 0xe0) len = 2;
        else if (b >= 0xe0 && b < 0xf0) len = 3;
        else if (b >= 0xf0 && b < 0xf5) len = 4;
        if (len > 1) {
            if (i + len > bytes.length) break; // cut off at the preview limit
            cp = b & (0xff >> (len + 1));
            for (let k = 1; k < len; k++) {
                const c = bytes[i + k];
                if ((c & 0xc0) !== 0x80) {
                    cp = 0xfffd;
                    len = k;
                    break;
                }
                cp = (cp << 6) | (c & 0x3f);
            }
        }
        chunk.push(cp);
        if (chunk.length >= 8192) flush();
        i += len;
    }
    flush();
    return out;
}

export type TextContent = { text: string; truncated: boolean; binary: boolean };

/** Reads up to TEXT_LIMIT bytes of a local file as text, and spots binary files. */
export function readTextFile(uri: string): TextContent {
    const file = new File(uri);
    const size = file.size ?? 0;
    const handle = file.open();
    try {
        const bytes = handle.readBytesSync(Math.min(size, TEXT_LIMIT));
        // NUL bytes near the start mean it's not really a text file.
        const binary = bytes.subarray(0, 8192).includes(0);
        let text = binary ? "" : decodeUtf8(bytes);
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // byte-order mark
        return { text, truncated: size > TEXT_LIMIT, binary };
    } finally {
        handle.close();
    }
}

// --- Text and code -----------------------------------------------------------

/** Vertical scroll position, for hiding the header while reading (filePrev.tsx). */
export type OnScrollY = (y: number) => void;

const scrollY = (onScrollY?: OnScrollY) =>
    onScrollY ? (e: NativeSyntheticEvent<NativeScrollEvent>) => onScrollY(e.nativeEvent.contentOffset.y) : undefined;

export function TextPreview({ content, wrap, onScrollY }: { content: TextContent; wrap: boolean; onScrollY?: OnScrollY }) {
    const styles = useThemedStyles(makeStyles);
    const font_size = useFontSize();
    // Render in blocks of lines so long files scroll smoothly.
    const blocks = useMemo(() => {
        const lines = content.text.split(/\r\n|\r|\n/);
        const out: { key: string; first: number; text: string }[] = [];
        for (let i = 0; i < lines.length; i += 100) {
            out.push({ key: String(i), first: i, text: lines.slice(i, i + 100).join("\n") });
        }
        return out;
    }, [content.text]);
    const gutterWidth = String(blocks.length * 100).length;

    const list = (
        <FlatList
            data={blocks}
            keyExtractor={(b) => b.key}
            renderItem={({ item }) => (
                <View style={styles.codeBlock}>
                    {!wrap && (
                        <Text style={[styles.gutter, { fontSize: font_size - 3, lineHeight: font_size + 5 }]}>
                            {item.text
                                .split("\n")
                                .map((_, k) => String(item.first + k + 1).padStart(gutterWidth))
                                .join("\n")}
                        </Text>
                    )}
                    <Text selectable style={[styles.code, { fontSize: font_size - 3, lineHeight: font_size + 5 }]}>
                        {item.text}
                    </Text>
                </View>
            )}
            ListFooterComponent={
                content.truncated ? (
                    <Text style={styles.note}>Showing the first {formatBytes(TEXT_LIMIT)}. Download the file to see all of it.</Text>
                ) : undefined
            }
            contentContainerStyle={styles.textContent}
            onScroll={scrollY(onScrollY)}
            scrollEventThrottle={32}
        />
    );

    // Code keeps its lines (scroll sideways); prose wraps.
    return wrap ? list : (
        <ScrollView horizontal contentContainerStyle={{ minWidth: "100%" }}>
            {list}
        </ScrollView>
    );
}

// --- CSV / TSV ---------------------------------------------------------------

/** RFC 4180-style parsing: quoted fields, "" escapes, newlines inside quotes. */
function parseDelimited(text: string, delimiter: string): { rows: string[][]; truncated: boolean } {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = "";
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quoted) {
            if (c === '"') {
                if (text[i + 1] === '"') {
                    field += '"';
                    i++;
                } else quoted = false;
            } else field += c;
        } else if (c === '"' && field === "") quoted = true;
        else if (c === delimiter) {
            row.push(field);
            field = "";
        } else if (c === "\n" || c === "\r") {
            if (c === "\r" && text[i + 1] === "\n") i++;
            row.push(field);
            rows.push(row.slice(0, MAX_COLS));
            row = [];
            field = "";
            if (rows.length >= MAX_ROWS) return { rows, truncated: true };
        } else field += c;
    }
    if (field !== "" || row.length > 0) {
        row.push(field);
        rows.push(row.slice(0, MAX_COLS));
    }
    return { rows, truncated: false };
}

export function TablePreview({
    content,
    delimiter,
    onScrollY,
}: {
    content: TextContent;
    delimiter: string;
    onScrollY?: OnScrollY;
}) {
    const styles = useThemedStyles(makeStyles);
    const font_size = useFontSize();
    const { rows, truncated } = useMemo(() => parseDelimited(content.text, delimiter), [content.text, delimiter]);
    const colCount = rows.reduce((n, r) => Math.max(n, r.length), 0);
    // Column widths from the longest value in the first 200 rows, within limits.
    const widths = useMemo(() => {
        const w = Array.from({ length: colCount }, () => 4);
        for (const r of rows.slice(0, 200)) r.forEach((v, i) => (w[i] = Math.max(w[i], Math.min(v.length, 40))));
        return w.map((chars) => chars * (font_size * 0.6) + 20);
    }, [rows, colCount, font_size]);

    if (rows.length === 0) return <Text style={styles.note}>This file is empty.</Text>;

    return (
        <ScrollView horizontal>
            <FlatList
                data={rows}
                keyExtractor={(_, i) => String(i)}
                stickyHeaderIndices={[0]}
                onScroll={scrollY(onScrollY)}
                scrollEventThrottle={32}
                renderItem={({ item, index }) => (
                    <View style={[styles.tableRow, index === 0 && styles.tableHeader, index % 2 === 0 && index > 0 && styles.tableStripe]}>
                        {Array.from({ length: colCount }, (_, c) => (
                            <Text
                                key={c}
                                numberOfLines={2}
                                style={[styles.cell, { width: widths[c], fontSize: font_size - 2 }, index === 0 && styles.headerCell]}
                            >
                                {item[c] ?? ""}
                            </Text>
                        ))}
                    </View>
                )}
                ListFooterComponent={
                    truncated || content.truncated ? (
                        <Text style={styles.note}>Showing the first {rows.length} rows. Download the file to see all of it.</Text>
                    ) : undefined
                }
            />
        </ScrollView>
    );
}

// --- Images ------------------------------------------------------------------

/** `onTap`: a single tap on the image (filePrev.tsx toggles the header). */
export function ImagePreview({
    uri,
    placeholderUri,
    onError,
    onTap,
    onZoom,
    onLoadSize,
}: {
    uri: string;
    /** Shown (scaled up) until `uri` has loaded, e.g. the preview while the original loads. */
    placeholderUri?: string | null;
    onError: () => void;
    onTap?: () => void;
    /** Pinch-zoom scale, 1 = fitted (iOS). */
    onZoom?: (scale: number) => void;
    /** Pixel size of the loaded picture. */
    onLoadSize?: (width: number, height: number) => void;
}) {
    const styles = useThemedStyles(makeStyles);
    return (
        // Pinch to zoom (iOS ScrollView zooming). Same component when `uri`
        // changes (preview → original), so the zoom is kept.
        <ScrollView
            onScroll={onZoom ? (e) => onZoom(e.nativeEvent.zoomScale ?? 1) : undefined}
            scrollEventThrottle={100}
            style={styles.dark}
            contentContainerStyle={styles.fill}
            maximumZoomScale={6}
            minimumZoomScale={1}
            centerContent
            showsHorizontalScrollIndicator={false}
            showsVerticalScrollIndicator={false}
        >
            <Pressable style={styles.fill} onPress={onTap} accessibilityLabel="Show or hide the toolbar">
                {/* Previews come upright (EXIF already applied): never rotate them. */}
                <Image
                    source={{ uri }}
                    placeholder={placeholderUri ? { uri: placeholderUri } : undefined}
                    placeholderContentFit="contain"
                    style={styles.fill}
                    contentFit="contain"
                    onError={onError}
                    onLoad={(e) => onLoadSize?.(e.source.width, e.source.height)}
                />
            </Pressable>
        </ScrollView>
    );
}

// --- Video and audio ---------------------------------------------------------

export function MediaPreview({
    uri,
    audio,
    onError,
    onPlayingChange,
    artworkUri,
    onReady,
}: {
    /** Ready to play (filePrev.tsx keeps its loading screen up until then). */
    onReady?: () => void;
    uri: string;
    audio: boolean;
    /** Audio: the album's cover art (a host preview), instead of the ♫ glyph. */
    artworkUri?: string | null;
    onError: (message: string) => void;
    /** Playing or paused (filePrev.tsx hides the header while a video plays). */
    onPlayingChange?: (playing: boolean) => void;
}) {
    const styles = useThemedStyles(makeStyles);
    const player = useVideoPlayer(uri, (p) => p.play());
    useEventListener(player, "playingChange", ({ isPlaying }) => onPlayingChange?.(isPlaying));
    // e.g. MKV / AVI / WebM on iPhone, which AVFoundation can't play.
    useEventListener(player, "statusChange", ({ status, error }) => {
        if (status === "error") onError(error?.message ?? "This format can't be played on this phone.");
        else if (status === "readyToPlay") onReady?.();
    });
    // Already ready before the listener was attached.
    useEffect(() => {
        if (player.status === "readyToPlay") onReady?.();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [player]);

    return (
        <View style={[styles.fill, styles.dark, audio && styles.audio]}>
            {audio &&
                (artworkUri ? (
                    <Image source={{ uri: artworkUri }} style={styles.artwork} contentFit="contain" />
                ) : (
                    <Text style={styles.audioGlyph}>♫</Text>
                ))}
            <VideoView
                player={player}
                style={audio ? styles.audioControls : styles.fill}
                nativeControls
                contentFit="contain"
                fullscreenOptions={{ enable: !audio }}
            />
        </View>
    );
}

// --- Documents (iOS) ---------------------------------------------------------

/** PDF, Word, Excel, PowerPoint, Pages, Numbers, Keynote, RTF… via WKWebView. */
export function DocumentPreview({
    uri,
    onError,
    onScrollY,
    onReady,
}: {
    uri: string;
    onError: (message: string) => void;
    onScrollY?: OnScrollY;
    /** The document has rendered (filePrev.tsx keeps its loading screen up until then). */
    onReady?: () => void;
}) {
    const styles = useThemedStyles(makeStyles);
    const folder = uri.slice(0, uri.lastIndexOf("/") + 1);
    return (
        <WebView
            source={{ uri }}
            style={styles.fill}
            originWhitelist={["*"]}
            allowFileAccess
            allowingReadAccessToURL={folder}
            onError={(e) => onError(e.nativeEvent.description || "This document couldn't be shown.")}
            onLoadEnd={onReady}
            onScroll={onScrollY ? (e: WebViewScrollEvent) => onScrollY(e.nativeEvent.contentOffset.y) : undefined}
        />
    );
}

const makeStyles = (c: Colors) => StyleSheet.create({
    fill: {
        flex: 1,
    },
    dark: {
        backgroundColor: "black",
    },
    textContent: {
        padding: 12,
    },
    codeBlock: {
        flexDirection: "row",
        gap: 12,
    },
    gutter: {
        fontFamily: MONO,
        color: c.codeGutter,
        textAlign: "right",
    },
    code: {
        fontFamily: MONO,
        color: c.codeText,
        flexShrink: 1,
    },
    note: {
        color: c.textSecondary,
        textAlign: "center",
        padding: 16,
    },
    tableRow: {
        flexDirection: "row",
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: c.separator,
    },
    tableHeader: {
        backgroundColor: c.secondaryBackground,
    },
    tableStripe: {
        backgroundColor: c.tableAltRow,
    },
    cell: {
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRightWidth: StyleSheet.hairlineWidth,
        borderRightColor: c.hairline,
    },
    headerCell: {
        fontWeight: "600",
    },
    audio: {
        justifyContent: "center",
        alignItems: "center",
        gap: 24,
    },
    audioGlyph: {
        fontSize: 96,
        color: "#8E8E93",
    },
    artwork: {
        width: "80%",
        aspectRatio: 1,
        borderRadius: 8,
    },
    audioControls: {
        width: "90%",
        height: 120,
    },
});
