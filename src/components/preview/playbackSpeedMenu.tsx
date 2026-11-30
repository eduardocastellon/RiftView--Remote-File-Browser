// "Playback Speed" menu: a column of speeds with a check next to the current
// one. Opens just above the button that shows it, styled and animated like
// the file options menu (components/fileEntry.tsx): it grows out of the
// button and shrinks back into it when closed.
//
//   <PlaybackSpeedMenu visible={open} anchor={buttonRect} speed={speed}
//       onSelect={(s) => { setSpeed(s); setOpen(false); }} onClose={() => setOpen(false)} />

import { useEffect, useState } from "react";
import {
    type LayoutChangeEvent,
    Modal,
    Pressable,
    ScrollView,
    StyleSheet,
    TouchableOpacity,
    useWindowDimensions,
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
import Svg, { Path } from "react-native-svg";
import { scheduleOnRN } from "react-native-worklets";
import { useFontSize } from "../../hooks/font-size";
import { type Colors, useColors, useThemedStyles } from "../../theme/colors";
import { Text } from "../themed";

export const PLAYBACK_SPEEDS = [0.5, 1, 1.25, 1.5, 2, 4, 8, 10] as const;

/** The button's rectangle in window coordinates (from measureInWindow). */
export type MenuAnchor = { x: number; y: number; width: number; height: number };

const ITEM_HEIGHT = 44;
const TITLE_HEIGHT = 30;
const PADDING = 6;
const MENU_WIDTH = 200;
/** Space between the menu and the button. */
const GAP = 8;
const SCREEN_MARGIN = 16;

export function PlaybackSpeedMenu({
    visible,
    anchor,
    speed,
    onSelect,
    onClose,
}: {
    visible: boolean;
    anchor: MenuAnchor | null;
    speed: number;
    /** A speed was tapped. The parent sets it and closes the menu. */
    onSelect: (speed: number) => void;
    onClose: () => void;
}) {
    const styles = useThemedStyles(makeStyles);
    const c = useColors();
    const font_size = useFontSize();
    const insets = useSafeAreaInsets();
    const { width: screenWidth, height: screenHeight } = useWindowDimensions();

    // --- Position: above the button, right edges lined up -------------------
    // Never taller than the screen (landscape, from the video player's
    // fullscreen): the speeds scroll instead.
    const fullHeight = TITLE_HEIGHT + PLAYBACK_SPEEDS.length * ITEM_HEIGHT + PADDING * 2;
    const roomy = screenHeight - insets.top - insets.bottom - SCREEN_MARGIN * 2;
    const menuHeight = Math.min(fullHeight, roomy);
    const a = anchor ?? { x: 0, y: 0, width: 0, height: 0 };
    const top = Math.max(insets.top + SCREEN_MARGIN, a.y - GAP - menuHeight);
    const right = Math.max(SCREEN_MARGIN, screenWidth - (a.x + a.width));

    // --- Grow-from-the-button animation (same as the file options menu) -----
    const reduceMotion = useReducedMotion();
    /** 0 = a dot on the button (or invisible), 1 = the full menu. */
    const progress = useSharedValue(0);
    /** The Modal stays up until the closing animation has finished. */
    const [modalShown, setModalShown] = useState(false);
    if (visible && !modalShown) setModalShown(true);
    /** The button's centre inside the menu: the point it grows from. */
    const [origin, setOrigin] = useState<{ x: number; y: number } | null>(null);

    function onMenuLayout(e: LayoutChangeEvent) {
        const { x, y } = e.nativeEvent.layout;
        setOrigin({ x: a.x + a.width / 2 - x, y: a.y + a.height / 2 - y });
    }

    useEffect(() => {
        if (visible) {
            if (!origin) return;
            progress.set(
                reduceMotion
                    ? withTiming(1, { duration: 150 })
                    : withSpring(1, { damping: 18, stiffness: 260, mass: 0.7 }),
            );
        } else {
            progress.set(
                withTiming(0, { duration: reduceMotion ? 120 : 170, easing: Easing.in(Easing.cubic) }, (finished) => {
                    if (finished) {
                        scheduleOnRN(setModalShown, false);
                        scheduleOnRN(setOrigin, null); // re-measure next time (the button may have moved)
                    }
                }),
            );
        }
    }, [visible, origin, reduceMotion, progress]);

    const backdropStyle = useAnimatedStyle(() => ({
        opacity: interpolate(progress.get(), [0, 1], [0, 1], Extrapolation.CLAMP),
    }));
    const menuStyle = useAnimatedStyle(() => {
        const p = progress.get();
        if (reduceMotion) return { opacity: interpolate(p, [0, 1], [0, 1], Extrapolation.CLAMP) };
        return {
            opacity: interpolate(p, [0, 0.12], [0, 1], Extrapolation.CLAMP),
            transform: [{ scale: interpolate(p, [0, 1], [0.04, 1]) }],
            borderRadius: interpolate(p, [0, 0.7, 1], [200, 36, 12], Extrapolation.CLAMP),
        };
    });

    return (
        <Modal
            transparent
            visible={modalShown}
            animationType="none"
            onRequestClose={onClose}
            statusBarTranslucent
            // iOS Modals are portrait-only by default; opened from the video
            // player's fullscreen (locked to landscape) that crashes the app.
            supportedOrientations={["portrait", "landscape", "landscape-left", "landscape-right"]}
        >
            {/* Tap outside the menu to close it. */}
            <Animated.View style={[StyleSheet.absoluteFill, backdropStyle]}>
                <Pressable style={styles.backdrop} onPress={onClose} accessibilityLabel="Close playback speed" />
            </Animated.View>

            <Animated.View
                onLayout={onMenuLayout}
                style={[
                    styles.menu,
                    { top, right, height: menuHeight },
                    origin && { transformOrigin: [origin.x, origin.y, 0] },
                    menuStyle,
                ]}
            >
                <Text style={styles.title}>Playback Speed</Text>
                <ScrollView bounces={false} scrollEnabled={menuHeight < fullHeight}>
                {PLAYBACK_SPEEDS.map((s) => {
                    const selected = s === speed;
                    return (
                        <TouchableOpacity
                            key={s}
                            style={styles.item}
                            onPress={() => onSelect(s)}
                            accessibilityRole="button"
                            accessibilityState={{ selected }}
                        >
                            <Text style={{ fontSize: font_size, fontWeight: selected ? "600" : "400" }}>{s}x</Text>
                            {selected && (
                                <Svg width={20} height={20} viewBox="0 0 24 24" color={c.text} fill="none"
                                    stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                                    <Path d="M20 6 9 17l-5-5" />
                                </Svg>
                            )}
                        </TouchableOpacity>
                    );
                })}
                </ScrollView>
            </Animated.View>
        </Modal>
    );
}

const makeStyles = (c: Colors) => StyleSheet.create({
    backdrop: {
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: c.highlight,
    },
    menu: {
        position: "absolute",
        width: MENU_WIDTH,
        paddingVertical: PADDING,
        backgroundColor: c.surface,
        borderRadius: 12,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: c.surfaceBorder,
        shadowColor: c.shadow,
        shadowOpacity: 0.15,
        shadowRadius: 12,
        shadowOffset: { width: 0, height: 4 },
        elevation: 8,
    },
    title: {
        height: TITLE_HEIGHT,
        color: c.textSecondary,
        paddingHorizontal: 16,
        paddingTop: 6,
    },
    item: {
        height: ITEM_HEIGHT,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        paddingHorizontal: 16,
    },
});
