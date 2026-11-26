import { useRef, useState, type ReactNode } from "react";
import {
    Image,
    Modal,
    Platform,
    Pressable,
    StyleSheet,
    TouchableOpacity,
    useWindowDimensions,
    View,
    type ImageSourcePropType,
    type ViewInstance,
} from "react-native";
import { Text } from "./themed";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useFontSize } from "../hooks/font-size";
import {
    ArrowDownToLineIcon,
    CopyIcon,
    ExternalLinkIcon,
    InfoIcon,
    MoveIcon,
    PencilIcon,
    TrashIcon,
    type IconProps,
} from "./icons";
import { useColors, useThemedStyles, type Colors } from "../theme/colors";

const icons = {
    folder: require("@/assets/browse/folder.png"),
    file: require("@/assets/browse/file.png"),
    document: require("@/assets/browse/document.png"),
    image: require("@/assets/browse/image.png"),
    pdf: require("@/assets/browse/pdf.png"),
    slides: require("@/assets/browse/slides.png"),
    spreadsheet: require("@/assets/browse/spreadsheet.png"),
    video: require("@/assets/browse/video.png"),
    audio: require("@/assets/browse/audio.png"),
} satisfies Record<string, ImageSourcePropType>;

const extensionIcons: Record<string, keyof typeof icons> = {
    pdf: "pdf",
    xls: "spreadsheet", xlsx: "spreadsheet", csv: "spreadsheet", numbers: "spreadsheet", ods: "spreadsheet", tsv: "spreadsheet",
    ppt: "slides", pptx: "slides", key: "slides", odp: "slides",
    doc: "document", docx: "document", txt: "document", md: "document", rtf: "document", pages: "document", odt: "document",
    jpg: "image", jpeg: "image", png: "image", gif: "image", heic: "image", webp: "image", svg: "image", bmp: "image", tiff: "image",
    mp4: "video", mov: "video", mkv: "video", avi: "video", webm: "video", m4v: "video",
    mp3: "audio", m4a: "audio", m4b: "audio", aac: "audio", wav: "audio", wave: "audio", aif: "audio", aiff: "audio", aifc: "audio",
    caf: "audio", flac: "audio", alac: "audio", ogg: "audio", oga: "audio", opus: "audio", wma: "audio", amr: "audio", mid: "audio", midi: "audio",
};

/** Picks an icon from the MIME type, falling back to the file extension. */
export function iconFor(type: "directory" | "file", name: string, mime?: string): ImageSourcePropType {
    if (type === "directory") return icons.folder;
    if (mime) {
        if (mime.startsWith("image/")) return icons.image;
        if (mime.startsWith("video/")) return icons.video;
        if (mime.startsWith("audio/")) return icons.audio;
        if (mime === "application/pdf") return icons.pdf;
        if (/spreadsheet|excel|csv/.test(mime)) return icons.spreadsheet;
        if (/presentation|powerpoint/.test(mime)) return icons.slides;
        if (mime.startsWith("text/") || /word|document|rtf/.test(mime)) return icons.document;
    }
    const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
    return icons[extensionIcons[ext] ?? "file"];
}

export function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    const units = ["KB", "MB", "GB", "TB"];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

export function formatDate(ms: number): string {
    return new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

export type FileOptionKey = "open" | "rename" | "move" | "copy" | "info" | "download" | "delete";

type Props = {
    name: string;
    type: "directory" | "file";
    size?: number;
    modifiedMs?: number;
    mime?: string;
    onPress?: () => void;
    /** Long press opens the options menu; leave out to turn the menu off (e.g. shares). */
    onAction?: (key: FileOptionKey) => void;
    /** Greys out options that aren't possible (permissions, read-only share). */
    isActionEnabled?: (key: FileOptionKey) => boolean;
};

/** Where the options menu appears: the long-pressed row's position on screen. */
type Anchor = { y: number; height: number };

export default function FileEntry({ name, type, size, modifiedMs, mime, onPress, onAction, isActionEnabled }: Props) {
    const styles = useThemedStyles(makeStyles);
    const font_size = useFontSize();
    const rowRef = useRef<ViewInstance>(null);
    const [anchor, setAnchor] = useState<Anchor | null>(null);
    const [menuVisible, setMenuVisible] = useState(false);
    // The option chosen in the menu; it runs only after the menu has fully
    // closed. On iOS, presenting another modal (e.g. the Rename prompt) while
    // this one is still animating closed can crash or leave the screen stuck.
    const pendingAction = useRef<FileOptionKey | null>(null);

    // e.g. "1.2 MB · Mar 4, 2026"; size/date are optional in the API.
    const details = [
        type === "file" && size !== undefined ? formatBytes(size) : null,
        modifiedMs !== undefined ? formatDate(modifiedMs) : null,
    ].filter(Boolean).join(" · ");

    function openOptions() {
        // Measure the row so the menu can open right next to it.
        rowRef.current?.measureInWindow((_x, y, _width, height) => {
            setAnchor({ y, height });
            setMenuVisible(true);
        });
    }

    /** The menu has finished closing: remove it, then run the chosen option. */
    function afterMenuClosed() {
        setAnchor(null);
        const key = pendingAction.current;
        pendingAction.current = null;
        if (key) onAction?.(key);
    }

    function closeMenu(key: FileOptionKey | null) {
        pendingAction.current = key;
        setMenuVisible(false);
        // iOS reports the end of the close animation through onDismiss.
        if (Platform.OS !== "ios") afterMenuClosed();
    }

    return (
        <>
            {/* Wrapper View: measured to place the options menu next to the row. */}
            <View ref={rowRef} collapsable={false}>
            <TouchableOpacity
                style={[styles.container, anchor && styles.containerHighlighted]}
                onPress={onPress}
                onLongPress={onAction ? openOptions : undefined}
                delayLongPress={350}
            >
                <Image source={iconFor(type, name, mime)} style={styles.icon} />
                <View style={styles.text}>
                    <Text style={{ fontSize: font_size }} numberOfLines={1} ellipsizeMode="middle">{name}</Text>
                    {details ? <Text style={styles.details}>{details}</Text> : null}
                </View>
                {type === "directory" && <Text style={[styles.chevron, { fontSize: font_size + 6 }]}>›</Text>}
            </TouchableOpacity>
            </View>

            {anchor && onAction && (
                <Options
                    entry={{ name, type, size, modifiedMs, mime }}
                    anchor={anchor}
                    visible={menuVisible}
                    onClose={() => closeMenu(null)}
                    onDismiss={afterMenuClosed}
                    onAction={(key) => closeMenu(key)}
                    isActionEnabled={isActionEnabled ?? (() => true)}
                />
            )}
        </>
    );
}

type OptionsProps = {
    /** The FileEntry that was long-pressed. */
    entry: Pick<Props, "name" | "type" | "size" | "modifiedMs" | "mime">;
    anchor: Anchor;
    visible: boolean;
    onClose: () => void;
    /** iOS: the close animation finished. */
    onDismiss: () => void;
    onAction: (key: FileOptionKey) => void;
    isActionEnabled: (key: FileOptionKey) => boolean;
};

type Option = {
    key: FileOptionKey;
    label: string;
    Icon: (p: IconProps) => ReactNode;
    destructive?: boolean;
    /** Leave out for folders (e.g. downloads are files only). */
    filesOnly?: boolean;
};

const OPTIONS: Option[] = [
    { key: "open", label: "Open", Icon: ExternalLinkIcon },
    { key: "rename", label: "Rename", Icon: PencilIcon },
    { key: "move", label: "Move", Icon: MoveIcon },
    { key: "copy", label: "Copy", Icon: CopyIcon },
    { key: "info", label: "View info", Icon: InfoIcon },
    { key: "download", label: "Download", Icon: ArrowDownToLineIcon, filesOnly: true },
    { key: "delete", label: "Delete", Icon: TrashIcon, destructive: true },
];

const MENU_ITEM_HEIGHT = 44;
/** Name shown above the options, plus the menu's vertical padding. */
const MENU_TITLE_HEIGHT = 30;
const SCREEN_MARGIN = 16;

// Long press on a FileEntry opens this small menu next to it (on the right).
// The folder screen handles each option (see src/hooks/file-actions.tsx).
const Options = ({ entry, anchor, visible, onClose, onDismiss, onAction, isActionEnabled }: OptionsProps) => {
    const styles = useThemedStyles(makeStyles);
    const c = useColors();
    const font_size = useFontSize();
    const insets = useSafeAreaInsets();
    const { height: screenHeight } = useWindowDimensions();

    const options = OPTIONS.filter((o) => !(o.filesOnly && entry.type === "directory"));
    const menuHeight = MENU_TITLE_HEIGHT + options.length * MENU_ITEM_HEIGHT + 12;

    // Open just below the middle of the row; flip above it near the bottom
    // of the screen, and never go off the top or bottom.
    const below = anchor.y + anchor.height / 2;
    const fitsBelow = below + menuHeight <= screenHeight - insets.bottom - SCREEN_MARGIN;
    const top = Math.max(
        insets.top + SCREEN_MARGIN,
        fitsBelow ? below : anchor.y + anchor.height / 2 - menuHeight,
    );

    function choose(option: Option) {
        onAction(option.key); // closes the menu, then runs the option
    }

    return (
        <Modal transparent visible={visible} animationType="fade" onRequestClose={onClose} onDismiss={onDismiss}>
            {/* Tap outside the menu to close it. */}
            <Pressable style={styles.backdrop} onPress={onClose} accessibilityLabel="Close options" />

            <View style={[styles.moreOptions, { top }]}>
                <Text style={styles.menuTitle} numberOfLines={1} ellipsizeMode="middle">{entry.name}</Text>
                {options.map((option) => {
                    const enabled = isActionEnabled(option.key);
                    const color = !enabled ? c.disabled : option.destructive ? c.destructive : c.text;
                    return (
                        <TouchableOpacity
                            key={option.key}
                            style={styles.menuItem}
                            onPress={() => choose(option)}
                            disabled={!enabled}
                            accessibilityRole="button"
                            accessibilityState={{ disabled: !enabled }}
                        >
                            <option.Icon size={20} color={color} />
                            <Text style={{ fontSize: font_size, color }}>{option.label}</Text>
                        </TouchableOpacity>
                    );
                })}
            </View>
        </Modal>
    );
};

const makeStyles = (c: Colors) => StyleSheet.create({
    container: {
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingVertical: 10,
        paddingHorizontal: 16,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: c.separator,
    },
    icon: {
        width: 32,
        height: 32,
    },
    // flex: 1 so long names truncate instead of pushing the chevron off-screen.
    text: {
        flex: 1,
    },
    details: {
        color: c.textSecondary,
        marginTop: 2,
    },
    chevron: {
        color: c.separator,
    },
    containerHighlighted: {
        backgroundColor: c.highlight,
    },
    backdrop: {
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: c.highlight,
    },
    moreOptions: {
        position: "absolute",
        right: SCREEN_MARGIN,
        minWidth: 200,
        maxWidth: "70%",
        flexDirection: "column",
        paddingVertical: 6,
        backgroundColor: c.surface,
        borderRadius: 12,
        shadowColor: c.shadow,
        shadowOpacity: 0.15,
        shadowRadius: 12,
        shadowOffset: { width: 0, height: 4 },
        elevation: 8, // Android shadow
    },
    menuTitle: {
        color: c.textSecondary,
        paddingHorizontal: 16,
        paddingTop: 6,
        paddingBottom: 4,
    },
    menuItem: {
        height: MENU_ITEM_HEIGHT,
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingHorizontal: 16,
    },
});
