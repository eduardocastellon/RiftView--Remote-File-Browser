// A number-line slider: a row of ticks, one per step, labels
// under some ticks, and a vertical line as the thumb. The thumb starts
// at `value` (0 = centre for -24…24) and always snaps to whole steps.
//
//   <NumberLineSlider value={pitch} onValueChange={setPitch} />   // -24…24, labels -24 -12 0 12 24
//
// Touch anywhere on the slider to jump to the nearest step, or drag.

import { useEffect, useState } from "react";
import { type LayoutChangeEvent, type StyleProp, StyleSheet, View, type ViewStyle } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useFontSize } from "../hooks/font-size";
import { useColors } from "../theme/colors";
import { Text } from "./themed";

export type NumberLineSliderColors = {
    /** Step ticks. Default: theme separator. */
    tick?: string;
    /** The thumb. Default: theme text colour (black in light mode, white in dark). */
    thumb?: string;
    /** Labels. Default: theme secondary text (the one under the thumb uses text). */
    label?: string;
};

export type NumberLineSliderProps = {
    value: number;
    onValueChange?: (value: number) => void;
    /** Finger lifted, with the final value. */
    onSlidingComplete?: (value: number) => void;
    /** @default -24 */
    min?: number;
    /** @default 24 */
    max?: number;
    /** @default 1 */
    step?: number;
    /** Values that get a label (and a taller tick) under the line. @default [min, -12, 0, 12, max] */
    labels?: number[];
    /** @default 3 */
    thumbWidth?: number;
    /** @default 29 */
    thumbHeight?: number;
    colors?: NumberLineSliderColors;
    disabled?: boolean;
    style?: StyleProp<ViewStyle>;
};

/** Height of the line area (the touch target); the line runs through its middle. */
const LINE_AREA = 32;
/** Space at each end so the thumb and the end labels aren't cut off. */
const INSET = 14;
const LABEL_WIDTH = 40;
const MINOR_TICK = 12;
const MAJOR_TICK = 20;

export function NumberLineSlider({
    value,
    onValueChange,
    onSlidingComplete,
    min = -24,
    max = 24,
    step = 1,
    labels = [min, -12, 0, 12, max],
    thumbWidth = 3,
    thumbHeight = 29,
    colors,
    disabled = false,
    style,
}: NumberLineSliderProps) {
    const c = useColors();
    // Labels follow Settings → Text Size (12 pt at the "regular" size, 16).
    const labelSize = useFontSize() * 0.75;
    const tickColor = colors?.tick ?? c.separator;
    const thumbColor = colors?.thumb ?? c.text;
    const labelColor = colors?.label ?? c.textSecondary;

    const [width, setWidth] = useState(0);
    const usable = useSharedValue(0); // width between the insets
    const current = useSharedValue(clampStep(value, min, max, step)); // snapped value shown
    const dragging = useSharedValue(false);
    const thumbScale = useSharedValue(1);

    // Follow the `value` prop, except while the user is dragging.
    useEffect(() => {
        if (!dragging.get()) current.set(clampStep(value, min, max, step));
    }, [value, min, max, step, current, dragging]);

    function onLayout(e: LayoutChangeEvent) {
        const w = e.nativeEvent.layout.width;
        setWidth(w);
        usable.set(Math.max(w - INSET * 2, 0));
    }

    /** Value for a touch at `x` (snapped to `step`). */
    function valueAt(x: number): number {
        "worklet";
        const u = usable.get();
        const p = u > 0 ? (x - INSET) / u : 0.5;
        return clampStep(min + p * (max - min), min, max, step);
    }

    function move(x: number) {
        "worklet";
        const v = valueAt(x);
        if (v !== current.get()) {
            current.set(v);
            if (onValueChange) scheduleOnRN(onValueChange, v);
        }
    }

    const pan = usePanGesture({
        enabled: !disabled,
        minDistance: 0, // a tap jumps to the nearest step
        onActivate: (e) => {
            dragging.set(true);
            thumbScale.set(withTiming(1.3, { duration: 120 }));
            move(e.x);
        },
        onUpdate: (e) => move(e.x),
        onFinalize: () => {
            if (!dragging.get()) return;
            dragging.set(false);
            thumbScale.set(withTiming(1, { duration: 120 }));
            if (onSlidingComplete) scheduleOnRN(onSlidingComplete, current.get());
        },
    });

    // The thumb glides to each step instead of jumping.
    const thumbStyle = useAnimatedStyle(() => {
        const x = INSET + ((current.get() - min) / (max - min)) * usable.get();
        return {
            transform: [
                { translateX: withTiming(x - thumbWidth / 2, { duration: 40 }) },
                { scaleY: thumbScale.get() },
            ],
        };
    });

    // Position (in points) of a value, for ticks and labels.
    const xOf = (v: number) => INSET + ((v - min) / (max - min)) * Math.max(width - INSET * 2, 0);
    const steps: number[] = [];
    for (let v = min; v <= max + 1e-9; v += step) steps.push(Math.round(v / step) * step);
    const shown = clampStep(value, min, max, step);

    return (
        <View style={[{ opacity: disabled ? 0.4 : 1 }, style]}>
            <GestureDetector gesture={pan}>
                <Animated.View
                    style={styles.lineArea}
                    onLayout={onLayout}
                    accessibilityRole="adjustable"
                    accessibilityValue={{ min, max, now: shown }}
                >
                    {width > 0 &&
                        steps.map((v) => {
                            const major = labels.includes(v);
                            const h = major ? MAJOR_TICK : MINOR_TICK;
                            return (
                                <View
                                    key={v}
                                    pointerEvents="none"
                                    style={[
                                        styles.tick,
                                        { left: xOf(v) - 0.5, height: h, top: (LINE_AREA - h) / 2, backgroundColor: tickColor },
                                    ]}
                                />
                            );
                        })}
                    {width > 0 && (
                        <Animated.View
                            pointerEvents="none"
                            style={[
                                styles.thumb,
                                {
                                    width: thumbWidth,
                                    height: thumbHeight,
                                    borderRadius: thumbHeight / 2,
                                    top: (LINE_AREA - thumbHeight) / 2,
                                    backgroundColor: thumbColor,
                                },
                                thumbStyle,
                            ]}
                        />
                    )}
                </Animated.View>
            </GestureDetector>

            {/* Labels under the line, centred on their ticks. */}
            <View style={styles.labels}>
                {width > 0 &&
                    labels.map((v) => (
                        <Text
                            key={v}
                            style={[
                                styles.label,
                                { left: xOf(v) - LABEL_WIDTH / 2, fontSize: labelSize, color: v === shown ? c.text : labelColor },
                                v === shown && styles.labelActive,
                            ]}
                        >
                            {v}
                        </Text>
                    ))}
            </View>
        </View>
    );
}

/** Snap to the nearest step and keep within min…max. */
function clampStep(v: number, min: number, max: number, step: number): number {
    "worklet";
    const snapped = Math.round((v - min) / step) * step + min;
    return Math.min(Math.max(snapped, min), max);
}

const styles = StyleSheet.create({
    lineArea: {
        height: LINE_AREA,
        justifyContent: "center",
    },
    tick: {
        position: "absolute",
        width: 1,
    },
    thumb: {
        position: "absolute",
        left: 0,
    },
    labels: {
        height: 18,
        marginTop: 5,
    },
    label: {
        position: "absolute",
        width: LABEL_WIDTH,
        textAlign: "center",
        fontSize: 12,
        fontVariant: ["tabular-nums"],
    },
    labelActive: {
        fontWeight: "600",
    },
});
