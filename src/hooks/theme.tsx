// Light / dark theme preference (Settings → Theme), saved in secure-store.
//
// Until the user picks one, the app follows the phone's setting. Picking one
// calls Appearance.setColorScheme, which switches React Native's
// useColorScheme() AND the native parts (switches, alerts, keyboards, the
// status bar, web views) for the whole app. theme/colors.ts reads it.

import * as SecureStore from "expo-secure-store";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Appearance } from "react-native";

const STORAGE_KEY = "riftview.theme";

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

    function setPreference(next: ThemePreference) {
        setPreferenceState(next);
        SecureStore.setItemAsync(STORAGE_KEY, next).catch(() => {
            // Couldn't save: the choice still applies until the app restarts.
        });
    }

    return <ThemeContext.Provider value={{ preference, setPreference }}>{children}</ThemeContext.Provider>;
}

/** The saved choice and a setter that also saves it. For the Settings screen. */
export function useThemePreference(): ThemeContextValue {
    return useContext(ThemeContext);
}
