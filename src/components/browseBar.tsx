// Floating bar at the bottom of a browsing session. Drawn once by
// session/_layout.tsx, so it stays put while folders slide in and out under it.
//
//   back · forward · search · menu
//
// - search: the bar morphs into a search field that filters the current
//   folder by name (the folder screen reads the query from the session).
// - menu:   grows out of the menu button (Reanimated, like the file options
//           menu) into a small panel above the bar: New folder, New file, Upload,
//           Paste (finish a move), Transfers, Hide Hidden Files, Home,
//           End connection.
//
// Above the bar, strips appear while moving an item ("Move here") and while
// transfers run (tap for the Transfers panel).

import { BlurView } from "@sbaiahmed1/react-native-blur";
import { useEffect, useState, type ReactNode } from "react";
import {
    Alert,
    Keyboard,
    LayoutAnimation,
    Platform,
    Pressable,
    StyleSheet,
    TouchableOpacity,
    View,
} from "react-native";
import Animated, {
    Easing,
    Extrapolation,
    interpolate,
    useAnimatedStyle,
    useReducedMotion,
    useSharedValue,
    withSpring,
    withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { useFileActions } from "../hooks/file-actions";
import { useFontSize } from "../hooks/font-size";
import { useHiddenFiles } from "../hooks/hidden-files";
import { useSessionHistory } from "../hooks/session-history";
import { useTransfers } from "../hooks/transfers";
import { useColors, useIsDark, useThemedStyles, type Colors } from "../theme/colors";
import {
    ArrowDownToLineIcon,
    ArrowUpFromLineIcon,
    ChevronLeftIcon,
    ChevronRightIcon,
    ClipboardCheckIcon,
    FileIcon,
    FolderIcon,
    HouseIcon,
    LogOutIcon,
    MenuIcon,
    SearchIcon,
    SquareCheckIcon,
    SquareIcon,
    TerminalIcon,
    XIcon,
} from "./icons";
import { Text, TextInput } from "./themed";
import TransfersPanel, { progressText } from "./transfers-panel";

export const BROWSE_BAR_HEIGHT = 56;
/** Gap between the bar and the bottom safe-area edge (or the keyboard). */
const BAR_MARGIN = 12;


/** Bottom padding a scrolling list needs so its last rows can scroll above the bar (and its strips). */
export function useBrowseBarInset(): number {
    const insets = useSafeAreaInsets();
    const { clipboard } = useFileActions();
    const { activeCount } = useTransfers();
    const strips = (clipboard ? 1 : 0) + (activeCount > 0 ? 1 : 0);
    return BROWSE_BAR_HEIGHT + BAR_MARGIN + insets.bottom + 12 + strips * (44 + 8);
}

/** Height of the on-screen keyboard (0 when hidden), so the bar can sit above it. */
function useKeyboardHeight(): number {
    const [height, setHeight] = useState(0);
    useEffect(() => {
        // iOS has "will" events, so the bar moves together with the keyboard.
        const showEvent = Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow";
        const hideEvent = Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide";
        // No LayoutAnimation here: it applies to the app's next update wherever it
        // happens, and the keyboard often hides while a modal (e.g. the Rename
        // prompt) is being removed. Animating that removal crashes on iOS.
        const show = Keyboard.addListener(showEvent, (e) => setHeight(e.endCoordinates.height));
        const hide = Keyboard.addListener(hideEvent, () => setHeight(0));
        return () => {
            show.remove();
            hide.remove();
        };
    }, []);
    return height;
}

/** Animates the next layout change (bar ⇄ search field, menu open/close). */
const animateLayout = () => LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);

function IconButton({ label, onPress, disabled, children }: {
    label: string;
    onPress: () => void;
    disabled?: boolean;
    children: ReactNode;
}) {
    const styles = useThemedStyles(makeStyles);
    return (
        <TouchableOpacity
            style={styles.iconButton}
            onPress={onPress}
            disabled={disabled}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={label}
            accessibilityState={{ disabled }}
        >
            {children}
        </TouchableOpacity>
    );
}

function MenuItem({ label, icon, onPress, disabled, destructive }: {
    label: string;
    icon: ReactNode;
    onPress: () => void;
    disabled?: boolean;
    destructive?: boolean;
}) {
    const styles = useThemedStyles(makeStyles);
    const c = useColors();
    const font_size = useFontSize();
    const color = disabled ? c.disabled : destructive ? c.destructive : c.text;
    return (
        <TouchableOpacity
            style={styles.menuItem}
            onPress={onPress}
            disabled={disabled}
            accessibilityRole="button"
            accessibilityState={{ disabled }}
        >
            {icon}
            <Text style={{ fontSize: font_size, color }}>{label}</Text>
        </TouchableOpacity>
    );
}

/** A menu row with a checkbox. Toggles in place and keeps the menu open. */
function CheckItem({ label, checked, onToggle, iconSize }: {
    label: string;
    checked: boolean;
    onToggle: () => void;
    iconSize: number;
}) {
    const styles = useThemedStyles(makeStyles);
    const c = useColors();
    const font_size = useFontSize();
    return (
        <TouchableOpacity
            style={styles.menuItem}
            onPress={onToggle}
            accessibilityRole="checkbox"
            accessibilityState={{ checked }}
        >
            {checked
                ? <SquareCheckIcon size={iconSize} color={c.tint} />
                : <SquareIcon size={iconSize} color={c.text} />}
            <Text style={{ fontSize: font_size, color: c.text }}>{label}</Text>
        </TouchableOpacity>
    );
}

/** Height of each strip stacked above the bar (moving, transfers). */
const STRIP_HEIGHT = 44;
const STRIP_GAP = 8;

export default function BrowseBar() {
    const styles = useThemedStyles(makeStyles);
    const c = useColors();
    const isDark = useIsDark();
    const insets = useSafeAreaInsets();
    const keyboardHeight = useKeyboardHeight();
    const font_size = useFontSize();
    const iconSize = font_size + 8; // 24 at the regular text size
    const {
        canGoBack, canGoForward, goBack, goForward, goHome, exit,
        searchOpen, searchQuery, openSearch, setSearchQuery, closeSearch,
    } = useSessionHistory();
    const actions = useFileActions();
    const { transfers, activeCount } = useTransfers();
    const { hideHidden, setHideHidden } = useHiddenFiles();
    const [menuOpen, setMenuOpen] = useState(false);
    const [transfersOpen, setTransfersOpen] = useState(false);

    // --- Menu animation: grows out of the menu button, shrinks back into it ---
    const reduceMotion = useReducedMotion();
    /** 0 = a dot on the menu button (or invisible), 1 = the full menu. */
    const menuProgress = useSharedValue(0);
    /** Stays rendered while the closing animation plays. */
    const [menuMounted, setMenuMounted] = useState(false);
    const [menuSize, setMenuSize] = useState<{ width: number; height: number } | null>(null);
    /** Menu button centre, measured from the bar's right edge (the menu shares that edge). */
    const [barWidth, setBarWidth] = useState(0);
    const [menuButtonCenter, setMenuButtonCenter] = useState<number | null>(null);

    // Above the keyboard while typing, else above the home indicator.
    const barBottom = (keyboardHeight > 0 ? keyboardHeight : insets.bottom) + BAR_MARGIN;

    // Strips stacked above the bar: "Moving …" and transfer progress.
    const moving = actions.clipboard;
    const running = transfers.find((t) => t.state === "running") ?? transfers.find((t) => t.state === "queued");
    const showTransfers = activeCount > 0 && !!running;
    const movingBottom = barBottom + BROWSE_BAR_HEIGHT + STRIP_GAP;
    const transfersBottom = movingBottom + (moving ? STRIP_HEIGHT + STRIP_GAP : 0);
    const menuBottom = transfersBottom + (showTransfers ? STRIP_HEIGHT + STRIP_GAP : 0);

    function startSearch() {
        animateLayout();
        setMenuOpen(false);
        openSearch();
    }

    function endSearch() {
        animateLayout();
        Keyboard.dismiss();
        closeSearch();
    }

    function toggleMenu() {
        if (!menuOpen) setMenuMounted(true);
        setMenuOpen(!menuOpen);
    }

    // Grow the menu once it's measured; shrink it on close, then unmount it.
    const menuMeasured = !!menuSize && menuButtonCenter !== null && barWidth > 0;
    useEffect(() => {
        if (menuOpen) {
            if (!menuMeasured) return;
            menuProgress.value = reduceMotion
                ? withTiming(1, { duration: 150 })
                : withSpring(1, { damping: 18, stiffness: 260, mass: 0.7 });
        } else {
            menuProgress.value = withTiming(
                0,
                { duration: reduceMotion ? 120 : 170, easing: Easing.in(Easing.cubic) },
                (finished) => {
                    if (finished) scheduleOnRN(setMenuMounted, false);
                },
            );
        }
    }, [menuOpen, menuMeasured, reduceMotion, menuProgress]);

    const menuStyle = useAnimatedStyle(() => {
        const p = menuProgress.value;
        if (reduceMotion) return { opacity: interpolate(p, [0, 1], [0, 1], Extrapolation.CLAMP) };
        return {
            opacity: interpolate(p, [0, 0.12], [0, 1], Extrapolation.CLAMP),
            transform: [{ scale: interpolate(p, [0, 1], [0.04, 1]) }],
            borderRadius: interpolate(p, [0, 0.7, 1], [200, 36, 12], Extrapolation.CLAMP),
        };
    });
    /** The glass inside follows the menu's corners as it grows. */
    const menuGlassStyle = useAnimatedStyle(() => {
        if (reduceMotion) return { borderRadius: 12 };
        return { borderRadius: interpolate(menuProgress.value, [0, 0.7, 1], [200, 36, 12], Extrapolation.CLAMP) };
    });

    function fromMenu(action: () => void) {
        return () => {
            setMenuOpen(false);
            action();
        };
    }

    // Leaving pauses transfers; say so before ending the session.
    function endConnection() {
        if (activeCount === 0) {
            exit();
            return;
        }
        Alert.alert(
            "End the connection?",
            `${activeCount} ${activeCount === 1 ? "transfer is" : "transfers are"} still running. Uploads continue the next time you open this host; downloads resume if you download them again.`,
            [
                { text: "Stay", style: "cancel" },
                { text: "End connection", style: "destructive", onPress: exit },
            ],
        );
    }

    const pasteDisabled = !moving || !!actions.moveHereProblem;

    return (
        <>
            {menuOpen && (
                // Tap anywhere outside the menu to close it.
                <Pressable style={StyleSheet.absoluteFill} onPress={toggleMenu} accessibilityLabel="Close menu" />
            )}

            {menuMounted && (
                <Animated.View
                    onLayout={(e) => setMenuSize({ width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height })}
                    pointerEvents={menuOpen ? "auto" : "none"}
                    style={[
                        styles.menu,
                        { bottom: menuBottom },
                        // The point it grows from: the menu button's centre, below the menu.
                        menuMeasured && {
                            transformOrigin: [
                                menuSize!.width - (barWidth - menuButtonCenter!),
                                menuSize!.height + (menuBottom - barBottom - BROWSE_BAR_HEIGHT / 2),
                                0,
                            ],
                        },
                        menuStyle,
                    ]}
                >
                    {/* Frosted glass, like the bar: clipped to the menu's (animated)
                        corners here, so the outer view can keep its shadow. */}
                    <Animated.View style={[styles.menuGlass, menuGlassStyle]}>
                    <BlurView
                        blurType={isDark ? "systemThinMaterialDark" : "systemThinMaterialLight"}
                        blurAmount={20}
                        reducedTransparencyFallbackColor={c.surface}
                        style={StyleSheet.absoluteFill}
                    />
                    <View pointerEvents="none" style={styles.glassTint} />
                    {/* Terminal - Opens a terinal window: NOT FUNCTION AS OF NOW. DO NOT MAKE FUNCTIONAL */}
                    <MenuItem
                        label="Terminal"
                        icon={<TerminalIcon size={iconSize - 4} color={actions.canCreateFolderHere ? c.text : c.disabled} />}
                        onPress={()=>console.log("terminal button pressed")}/>
                    <View style={styles.menuDivider} />

                    {/* New folder: asks for a name; no name = cancelled. */}
                    <MenuItem
                        label="New Folder"
                        icon={<FolderIcon size={iconSize - 4} color={actions.canCreateFolderHere ? c.text : c.disabled} />}
                        onPress={fromMenu(actions.newFolder)}
                        disabled={!actions.canCreateFolderHere}
                    />

                    {/* New file: asks for a name with its extension (.txt, .md, .c…); no name = cancelled. */}
                    <MenuItem
                        label="New File"
                        icon={<FileIcon size={iconSize - 4} color={actions.canUploadHere ? c.text : c.disabled} />}
                        onPress={fromMenu(actions.newFile)}
                        disabled={!actions.canUploadHere}
                    />

                    {/* Upload: pick from Photos & Videos or Files into the current folder. */}
                    <MenuItem
                        label="Upload"
                        icon={<ArrowUpFromLineIcon size={iconSize - 4} color={actions.canUploadHere ? c.text : c.disabled} />}
                        onPress={fromMenu(actions.chooseUpload)}
                        disabled={!actions.canUploadHere}
                    />

                    {/* Paste: moves the item chosen with "Move" into the current folder. */}
                    <MenuItem
                        label={moving ? `Paste “${moving.entry.name}”` : "Paste"}
                        icon={<ClipboardCheckIcon size={iconSize - 4} color={pasteDisabled ? c.disabled : c.text} />}
                        onPress={fromMenu(actions.moveHere)}
                        disabled={pasteDisabled}
                    />

                    <View style={styles.menuDivider} />

                    <MenuItem
                        label={activeCount > 0 ? `Transfers (${activeCount})` : "Transfers"}
                        icon={<ArrowDownToLineIcon size={iconSize - 4} color={c.text} />}
                        onPress={fromMenu(() => setTransfersOpen(true))}
                    />

                    {/* Hides names starting with "." (on by default, remembered). */}
                    <CheckItem
                        label="Hide Hidden Files"
                        checked={hideHidden}
                        onToggle={() => setHideHidden(!hideHidden)}
                        iconSize={iconSize - 4}
                    />

                    <MenuItem
                        label="Home"
                        icon={<HouseIcon size={iconSize - 4} color={canGoBack ? c.text : c.disabled} />}
                        onPress={fromMenu(goHome)}
                        disabled={!canGoBack}
                    />

                    <View style={styles.menuDivider} />
                    <MenuItem
                        label="End Connection"
                        icon={<LogOutIcon size={iconSize - 4} color={c.destructive} />}
                        onPress={fromMenu(endConnection)}
                        destructive
                    />
                    </Animated.View>
                </Animated.View>
            )}

            {showTransfers && running && (
                <TouchableOpacity
                    style={[styles.strip, { bottom: transfersBottom }]}
                    onPress={() => setTransfersOpen(true)}
                    accessibilityRole="button"
                    accessibilityLabel="Show transfers"
                >
                    {running.kind === "upload"
                        ? <ArrowUpFromLineIcon size={18} color={c.tint} />
                        : <ArrowDownToLineIcon size={18} color={c.tint} />}
                    <Text style={styles.stripText} numberOfLines={1} ellipsizeMode="middle">
                        {running.label} · {progressText(running)}
                        {activeCount > 1 ? `  (+${activeCount - 1})` : ""}
                    </Text>
                </TouchableOpacity>
            )}

            {moving && (
                <View style={[styles.strip, { bottom: movingBottom }]}>
                    <Text style={styles.stripText} numberOfLines={1} ellipsizeMode="middle">
                        {actions.moveHereProblem ?? `Move “${moving.entry.name}” here?`}
                    </Text>
                    <TouchableOpacity onPress={actions.cancelMove} hitSlop={8} accessibilityRole="button">
                        <Text style={styles.stripCancel}>Cancel</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                        onPress={actions.moveHere}
                        disabled={!!actions.moveHereProblem}
                        hitSlop={8}
                        accessibilityRole="button"
                    >
                        <Text style={[styles.stripAction, !!actions.moveHereProblem && { color: c.disabled }]}>Move here</Text>
                    </TouchableOpacity>
                </View>
            )}

            {/* Frosted glass: the folder list shows through, blurred. The outer
                View carries the position and shadow (BlurView clips its contents,
                which would cut the shadow off). */}
            <View style={[styles.bar, { bottom: barBottom }]} onLayout={(e) => setBarWidth(e.nativeEvent.layout.width)}>
                <BlurView
                    blurType={isDark ? "systemThinMaterialDark" : "systemThinMaterialLight"}
                    blurAmount={20}
                    reducedTransparencyFallbackColor={c.surface}
                    style={styles.barGlass}
                >
                {/* Tint over the blur: black in dark mode, white in light mode.
                    (BlurView's overlayColor sits behind the blur on iOS and
                    turns solid, so it's a layer of its own here.) */}
                <View pointerEvents="none" style={styles.glassTint} />
                {searchOpen ? (
                    <>
                        <SearchIcon size={iconSize - 4} color={c.tint} />
                        <TextInput
                            style={[styles.searchInput, { fontSize: font_size }]}
                            value={searchQuery}
                            onChangeText={setSearchQuery}
                            placeholder="Search this folder"
                            placeholderTextColor={c.textTertiary}
                            autoFocus
                            autoCapitalize="none"
                            autoCorrect={false}
                            returnKeyType="search"
                            onSubmitEditing={() => Keyboard.dismiss()}
                            accessibilityLabel="Search this folder"
                        />
                        <IconButton key="close-search" label="Close search" onPress={endSearch}>
                            <XIcon size={iconSize} color={c.tint} />
                        </IconButton>
                    </>
                ) : (
                    <>
                        
                        <IconButton label="Back" onPress={goBack} disabled={!canGoBack}>
                            <ChevronLeftIcon size={iconSize} color={canGoBack ? c.tint : c.disabled} />
                        </IconButton>
                        <IconButton label="Forward" onPress={goForward} disabled={!canGoForward}>
                            <ChevronRightIcon size={iconSize} color={canGoForward ? c.tint : c.disabled} />
                        </IconButton>
                        <IconButton key="search" label="Search" onPress={startSearch}>
                            <SearchIcon size={iconSize} color={c.tint} />
                        </IconButton>
                        {/* Measured: the menu grows out of this button. */}
                        <View
                            onLayout={(e) => {
                                const { x, width } = e.nativeEvent.layout;
                                setMenuButtonCenter(x + width / 2);
                            }}
                        >
                            <IconButton label={menuOpen ? "Close menu" : "Menu"} onPress={toggleMenu}>
                                {menuOpen ? <XIcon size={iconSize} color={c.tint} /> : <MenuIcon size={iconSize} color={c.tint} />}
                            </IconButton>
                        </View>
                    </>
                )}
                </BlurView>
            </View>

            <TransfersPanel visible={transfersOpen} onClose={() => setTransfersOpen(false)} />
        </>
    );
}

const shadow = {
    shadowColor: "#000000",
    shadowOpacity: 0.12,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6, // Android shadow
} as const;

const makeStyles = (c: Colors) => StyleSheet.create({
    bar: {
        position: "absolute", // floats over the folder list
        left: 16,
        right: 16,
        height: BROWSE_BAR_HEIGHT,
        borderRadius: 1600,
        // boxShadow, not shadow*/elevation: its shape comes from the rounded
        // box, so it needs no background (the glass has none) and isn't drawn
        // underneath, where it would darken the glass.
        boxShadow: "0 4px 20px rgba(0, 0, 0, 0.12)",
    },
    barGlass: {
        flex: 1,
        flexDirection: "row",
        justifyContent: "space-around",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 12,
        borderRadius: 1600,
        overflow: "hidden", // round the blur's corners
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: c.surfaceBorder,
    },
    iconButton: {
        padding: 8,
    },
    glassTint: {
        ...StyleSheet.absoluteFill,
        backgroundColor: c.glassTint,
    },
    searchInput: {
        flex: 1,
        height: "100%",
    },
    menu: {
        position: "absolute",
        right: 16,
        minWidth: 200,
        borderRadius: 12,
        // boxShadow: no background needed (the glass has none), not drawn under it.
        boxShadow: "0 4px 20px rgba(0, 0, 0, 0.12)",
    },
    menuGlass: {
        paddingVertical: 6,
        overflow: "hidden", // round the blur's corners
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: c.surfaceBorder,
    },
    menuItem: {
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingHorizontal: 16,
        paddingVertical: 12,
    },
    strip: {
        position: "absolute",
        left: 16,
        right: 16,
        height: STRIP_HEIGHT,
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingHorizontal: 14,
        backgroundColor: c.surface,
        borderRadius: 12,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: c.surfaceBorder,
        ...shadow,
    },
    stripText: {
        flex: 1,
        color: c.text,
    },
    stripCancel: {
        color: c.destructive,
    },
    stripAction: {
        color: c.tint,
        fontWeight: "600",
    },
    menuDivider: {
        height: StyleSheet.hairlineWidth,
        backgroundColor: c.separator,
        marginHorizontal: 12,
    },
});
