// Sheet listing the session's uploads, downloads and moves, with progress,
// Cancel, and Share for finished downloads. Opened from the bottom bar.

import { FlatList, Modal, Platform, StyleSheet, TouchableOpacity, View } from "react-native";
import { Text } from "./themed";
import { useFontSize } from "../hooks/font-size";
import { useTransfers, type Transfer } from "../hooks/transfers";
import { formatBytes } from "./fileEntry";
import { ArrowDownToLineIcon, ArrowUpFromLineIcon, ExternalLinkIcon, MoveIcon } from "./icons";
import { useColors, useThemedStyles, type Colors } from "../theme/colors";

const kindVerb: Record<Transfer["kind"], string> = {
    upload: "Upload",
    download: "Download",
    open: "Open",
    move: "Move",
};

/** e.g. "12.4 MB of 80 MB · 15%", or the state when there's no byte progress. */
export function progressText(t: Transfer): string {
    switch (t.state) {
        case "queued": return "Waiting…";
        case "paused": return "Paused";
        case "cancelled": return "Cancelled";
        case "failed": return "Failed";
        case "done": return "Done";
    }
    if (t.total > 0) {
        const pct = Math.min(100, Math.floor((t.bytes / t.total) * 100));
        return `${formatBytes(t.bytes)} of ${formatBytes(t.total)} · ${pct}%`;
    }
    return t.bytes > 0 ? formatBytes(t.bytes) : "Starting…";
}

function KindIcon({ kind, color }: { kind: Transfer["kind"]; color: string }) {
    switch (kind) {
        case "upload": return <ArrowUpFromLineIcon size={20} color={color} />;
        case "download": return <ArrowDownToLineIcon size={20} color={color} />;
        case "open": return <ExternalLinkIcon size={20} color={color} />;
        case "move": return <MoveIcon size={20} color={color} />;
    }
}

function TransferRow({ t }: { t: Transfer }) {
    const styles = useThemedStyles(makeStyles);
    const c = useColors();
    const font_size = useFontSize();
    const { cancel, share } = useTransfers();
    const active = t.state === "queued" || t.state === "running";
    const fraction = t.total > 0 ? Math.min(1, t.bytes / t.total) : 0;

    return (
        <View style={styles.row}>
            <KindIcon kind={t.kind} color={t.state === "failed" ? c.destructive : c.textSecondary} />
            <View style={styles.rowText}>
                <Text style={{ fontSize: font_size }} numberOfLines={1} ellipsizeMode="middle">
                    {t.label}
                </Text>
                <Text style={styles.muted} numberOfLines={2}>
                    {kindVerb[t.kind]} · {progressText(t)}
                    {t.detail ? ` · ${t.detail}` : ""}
                </Text>
                {t.state === "running" && t.total > 0 && (
                    <View style={styles.track}>
                        <View style={[styles.fill, { width: `${fraction * 100}%` }]} />
                    </View>
                )}
                {t.message ? (
                    <Text style={t.state === "failed" ? styles.error : styles.muted}>{t.message}</Text>
                ) : null}
            </View>
            {active && (
                <TouchableOpacity onPress={() => cancel(t.id)} style={styles.rowButton} accessibilityRole="button">
                    <Text style={styles.cancel}>Cancel</Text>
                </TouchableOpacity>
            )}
            {t.state === "done" && t.localUri && (
                <TouchableOpacity onPress={() => share(t.localUri!)} style={styles.rowButton} accessibilityRole="button">
                    <Text style={styles.link}>Share</Text>
                </TouchableOpacity>
            )}
        </View>
    );
}

export default function TransfersPanel({ visible, onClose }: { visible: boolean; onClose: () => void }) {
    const styles = useThemedStyles(makeStyles);
    const font_size = useFontSize();
    const { transfers, clearFinished } = useTransfers();
    const hasFinished = transfers.some((t) => t.state !== "queued" && t.state !== "running");

    return (
        <Modal
            visible={visible}
            animationType="slide"
            presentationStyle={Platform.OS === "ios" ? "pageSheet" : undefined}
            onRequestClose={onClose}
        >
            <View style={styles.sheet}>
                <View style={styles.header}>
                    <TouchableOpacity onPress={clearFinished} disabled={!hasFinished} accessibilityRole="button">
                        <Text style={[styles.link, !hasFinished && styles.disabled]}>Clear finished</Text>
                    </TouchableOpacity>
                    <Text style={[styles.title, { fontSize: font_size + 1 }]}>Transfers</Text>
                    <TouchableOpacity onPress={onClose} accessibilityRole="button">
                        <Text style={[styles.link, styles.bold]}>Done</Text>
                    </TouchableOpacity>
                </View>
                <FlatList
                    data={transfers}
                    keyExtractor={(t) => t.id}
                    renderItem={({ item }) => <TransferRow t={item} />}
                    ListEmptyComponent={<Text style={styles.empty}>No uploads, downloads or moves yet.</Text>}
                />
            </View>
        </Modal>
    );
}

const makeStyles = (c: Colors) => StyleSheet.create({
    sheet: {
        flex: 1,
        backgroundColor: c.background,
    },
    header: {
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        paddingHorizontal: 16,
        paddingVertical: 14,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: c.separator,
    },
    title: {
        fontWeight: "600",
    },
    row: {
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingHorizontal: 16,
        paddingVertical: 12,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: c.hairline,
    },
    rowText: {
        flex: 1,
        gap: 3,
    },
    rowButton: {
        paddingHorizontal: 6,
        paddingVertical: 6,
    },
    muted: {
        color: c.textSecondary,
    },
    error: {
        color: c.destructive,
    },
    track: {
        height: 4,
        borderRadius: 2,
        backgroundColor: c.hairline,
        overflow: "hidden",
        marginTop: 2,
    },
    fill: {
        height: "100%",
        backgroundColor: c.tint,
    },
    link: {
        color: c.tint,
    },
    bold: {
        fontWeight: "600",
    },
    disabled: {
        color: c.disabled,
    },
    cancel: {
        color: c.destructive,
    },
    empty: {
        color: c.textSecondary,
        textAlign: "center",
        marginTop: 40,
    },
});
