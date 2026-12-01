// Light / dark theme preference (Settings → Theme), saved in secure-store.
//
// Until the user picks one, the app follows the phone's setting. Picking one
// calls Appearance.setColorScheme, which switches React Native's
// useColorScheme() AND the native parts (switches, alerts, keyboards, the
// status bar, web views) for the whole app. theme/colors.ts reads it.
//
// Changing it from Settings cross-fades: a screenshot of the old theme is laid
// over the app, the theme switches underneath, and the screenshot fades out
// (0.3 s, ease-out). Without the screenshot (it failed, or Reduce Motion is on)
// the theme switches at once.

import * as SecureStore from "expo-secure-store";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Appearance, Image, StyleSheet } from "react-native";
import Animated, { Easing, useReducedMotion, useSharedValue, useAnimatedStyle, withTiming } from "react-native-reanimated";
import { captureScreen, releaseCapture } from "react-native-view-shot";
import { scheduleOnRN } from "react-native-worklets";

const STORAGE_KEY = "riftview.theme";
const FADE_MS = 300;

export type ThemePreference = "system" | "light" | "dark";

type ThemeContextValue = {
    preference: ThemePreference;
    setPreference: (preference: ThemePreference) => void;
};

const ThemeContext = createContext<ThemeContextValue>({
    preference: "system",
    setPreference: () => {},
});

const isPreference = (v: string | null): v is ThemePreference => v === "system" || v === "light" || v === "dark";

export function ThemePreferenceProvider({ children }: { children: ReactNode }) {
    const [preference, setPreferenceState] = useState<ThemePreference>("system");

    // Load the saved choice once at startup (the phone's setting until it arrives).
    useEffect(() => {
        SecureStore.getItemAsync(STORAGE_KEY)
            .then((saved) => {
                if (isPreference(saved)) setPreferenceState(saved);
            })
            .catch(() => {
                // Unreadable keychain: follow the phone.
            });
    }, []);

    useEffect(() => {
        Appearance.setColorScheme(preference === "system" ? "unspecified" : preference);
    }, [preference]);

    // --- Cross-fade between themes -------------------------------------------
    const reduceMotion = useReducedMotion();
    /** Screenshot of the old theme, shown over the app while it fades out. */
    const [snapshot, setSnapshot] = useState<{ uri: string; next: ThemePreference } | null>(null);
    const snapshotOpacity = useSharedValue(1);
    const snapshotStyle = useAnimatedStyle(() => ({ opacity: snapshotOpacity.get() }));

    function apply(next: ThemePreference) {
        setPreferenceState(next);
        SecureStore.setItemAsync(STORAGE_KEY, next).catch(() => {
            // Couldn't save: the choice still applies until the app restarts.
        });
    }

    function setPreference(next: ThemePreference) {
        if (next === preference) return;
        if (reduceMotion || snapshot) {
            apply(next);
            return;
        }
        let capture: Promise<string>;
        try {
            capture = captureScreen({ format: "jpg", quality: 0.9 });
        } catch {
            apply(next); // e.g. a build without the native module yet
            return;
        }
        capture
            .then((uri) => {
                snapshotOpacity.set(1);
                setSnapshot({ uri, next });
            })
            .catch(() => apply(next));
    }

    /** The screenshot is on screen and covers the app: switch underneath, then fade it out. */
    function onSnapshotShown() {
        if (!snapshot) return;
        apply(snapshot.next);
        const { uri } = snapshot;
        // A frame for the new theme to render under the screenshot first.
        requestAnimationFrame(() => {
            snapshotOpacity.set(
                withTiming(0, { duration: FADE_MS, easing: Easing.out(Easing.ease) }, (finished) => {
                    if (finished) scheduleOnRN(finishFade, uri);
                }),
            );
        });
    }

    function finishFade(uri: string) {
        setSnapshot(null);
        releaseCapture(uri);
    }

    return (
        <ThemeContext.Provider value={{ preference, setPreference }}>
            {children}
            {snapshot && (
                <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, snapshotStyle]}>
                    <Image
                        source={{ uri: snapshot.uri }}
                        style={StyleSheet.absoluteFill}
                        fadeDuration={0}
                        onLoad={onSnapshotShown}
                        onError={() => {
                            apply(snapshot.next);
                            finishFade(snapshot.uri);
                        }}
                    />
                </Animated.View>
            )}
        </ThemeContext.Provider>
    );
}

/** The saved choice and a setter that also saves it. For the Settings screen. */
export function useThemePreference(): ThemeContextValue {
    return useContext(ThemeContext);
}
