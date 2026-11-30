// A slider drawn in React Native (Gesture Handler + Reanimated), so every part
// can be styled: track colours, track height, thumb colour and size.
//
//   <Slider value={pos} min={0} max={duration} onValueChange={setPos}
//       colors={{ activeTrack: "#FF2D55", inactiveTrack: "#444", thumb: "#fff" }} />
//
// Touch anywhere on the track to jump there, or drag. The thumb grows while
// dragging. The drag runs on the UI thread; the JS callbacks get the value.

import { useEffect, useState } from "react";
import { type LayoutChangeEvent, type StyleProp, StyleSheet, type ViewStyle } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useColors } from "../theme/colors";

export type SliderColors = {
    /** The filled part, from the start to the thumb. Default: theme tint. */
    activeTrack?: string;
    /** The rest of the track. Default: theme hairline. */
    inactiveTrack?: string;
    /** Default: same as activeTrack. */
    thumb?: string;
};

export type SliderProps = {
    value: number;
    /** @default 0 */
    min?: number;
    /** @default 1 */
    max?: number;
    /** Snap to multiples of this (e.g. 1). Omit for a continuous slider. */
    step?: number;
    /** Called continuously while the user drags or taps. */
    onValueChange?: (value: number) => void;
    /** The finger went down (e.g. pause position updates from the player). */
    onSlidingStart?: (value: number) => void;
    /** The finger lifted (e.g. seek the player here). */
    onSlidingComplete?: (value: number) => void;
    disabled?: boolean;
    colors?: SliderColors;
    /** @default 4 */
    trackHeight?: number;
    /** Diameter in points; 0 hides the thumb. @default 16 */
    thumbSize?: number;
    /** Thumb scale while dragging. @default 1.4 */
    activeThumbScale?: number;
    style?: StyleProp<ViewStyle>;
};

/** Height of the touch area; the track is centred in it. */
const TOUCH_HEIGHT = 32;

export function Slider({
    value,
    min = 0,
    max = 1,
    step,
    onValueChange,
    onSlidingStart,
    onSlidingComplete,
    disabled = false,
    colors,
    trackHeight = 4,
    thumbSize = 16,
    activeThumbScale = 1.4,
    style,
}: SliderProps) {
    const c = useColors();
    const activeTrack = colors?.activeTrack ?? c.tint;
    const inactiveTrack = colors?.inactiveTrack ?? c.hairline;
    const thumb = colors?.thumb ?? activeTrack;

    const [width, setWidth] = useState(0);
    const trackWidth = useSharedValue(0);
    /** 0…1 position of the thumb. */
    const progress = useSharedValue(toProgress(value, min, max));
    const dragging = useSharedValue(false);
    const thumbScale = useSharedValue(1);

    // Follow the `value` prop, except while the user is dragging.
    useEffect(() => {
        if (!dragging.get()) progress.set(toProgress(value, min, max));
    }, [value, min, max, progress, dragging]);

    function onLayout(e: LayoutChangeEvent) {
        setWidth(e.nativeEvent.layout.width);
        trackWidth.set(e.nativeEvent.layout.width);
    }

    // Moves the thumb under the finger and returns the (snapped) value.
    function track(x: number): number {
        "worklet";
        const w = trackWidth.get();
        let p = w > 0 ? Math.min(Math.max(x / w, 0), 1) : 0;
        let v = min + p * (max - min);
        if (step && step > 0) {
            v = Math.min(Math.round((v - min) / step) * step + min, max);
            p = toProgress(v, min, max);
        }
        progress.set(p);
        return v;
    }

    const pan = usePanGesture({
        enabled: !disabled,
        minDistance: 0, // a tap jumps straight to that spot
        onActivate: (e) => {
            dragging.set(true);
            thumbScale.set(withTiming(activeThumbScale, { duration: 120 }));
            const v = track(e.x);
            if (onSlidingStart) scheduleOnRN(onSlidingStart, v);
            if (onValueChange) scheduleOnRN(onValueChange, v);
        },
        onUpdate: (e) => {
            const before = progress.get();
            const v = track(e.x);
            if (onValueChange && progress.get() !== before) scheduleOnRN(onValueChange, v);
        },
        onFinalize: () => {
            if (!dragging.get()) return;
            dragging.set(false);
            thumbScale.set(withTiming(1, { duration: 120 }));
            const v = min + progress.get() * (max - min);
            if (onSlidingComplete) scheduleOnRN(onSlidingComplete, v);
        },
    });

    const fillStyle = useAnimatedStyle(() => ({
        width: progress.get() * trackWidth.get(),
    }));
    const thumbStyle = useAnimatedStyle(() => ({
        transform: [
            { translateX: progress.get() * trackWidth.get() - thumbSize / 2 },
            { scale: thumbScale.get() },
        ],
    }));

    return (
        <GestureDetector gesture={pan}>
            <Animated.View
                onLayout={onLayout}
                style={[styles.touchArea, { opacity: disabled ? 0.4 : 1 }, style]}
                accessibilityRole="adjustable"
                accessibilityValue={{ min, max, now: Math.round(value) }}
            >
                <Animated.View
                    style={[
                        styles.track,
                        { height: trackHeight, borderRadius: trackHeight / 2, backgroundColor: inactiveTrack },
                    ]}
                >
                    <Animated.View style={[styles.fill, { backgroundColor: activeTrack }, fillStyle]} />
                </Animated.View>
                {thumbSize > 0 && width > 0 && (
                    <Animated.View
                        pointerEvents="none"
                        style={[
                            styles.thumb,
                            {
                                width: thumbSize,
                                height: thumbSize,
                                borderRadius: thumbSize / 2,
                                top: (TOUCH_HEIGHT - thumbSize) / 2,
                                backgroundColor: thumb,
                            },
                            thumbStyle,
                        ]}
                    />
                )}
            </Animated.View>
        </GestureDetector>
    );
}

function toProgress(value: number, min: number, max: number): number {
    "worklet";
    if (max <= min) return 0;
    return Math.min(Math.max((value - min) / (max - min), 0), 1);
}

const styles = StyleSheet.create({
    touchArea: {
        height: TOUCH_HEIGHT,
        justifyContent: "center",
    },
    track: {
        width: "100%",
        overflow: "hidden",
    },
    fill: {
        height: "100%",
    },
    thumb: {
        position: "absolute",
        left: 0,
        shadowColor: "#000",
        shadowOpacity: 0.25,
        shadowRadius: 3,
        shadowOffset: { width: 0, height: 1 },
        elevation: 2,
    },
});
