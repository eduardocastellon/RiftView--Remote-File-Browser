// Light and dark palettes (based on iOS system colours) and hooks to use them.
//
//   const c = useColors();                       // colours for the current theme
//   const styles = useThemedStyles(makeStyles);  // StyleSheet built from them
//
// The theme follows the phone's setting unless the user picked one in
// Settings (hooks/theme.tsx calls Appearance.setColorScheme), so
// useColorScheme() is the single source of truth.

import { useMemo } from "react";
import { useColorScheme } from "react-native";

export type Colors = {
    /** Screen background: solid, and the top of backgroundGradient (headers use it). */
    background: string;
    /** Every page's background, top of the screen to the bottom (CSS gradient for backgroundImage). */
    backgroundGradient: string;
    /** Grouped / secondary background: path bars, placeholders, table headers. */
    secondaryBackground: string;
    /** Floating surfaces: menus, sheets, the bottom bar, dialogs. */
    surface: string;
    /** Outline for floating surfaces (shadows don't show on black). */
    surfaceBorder: string;
    text: string;
    textSecondary: string;
    /** Placeholders, search glyphs. */
    textTertiary: string;
    /** Row dividers, input borders. */
    separator: string;
    /** Faint lines and tracks (progress bars, table grid). */
    hairline: string;
    /** See-through tint over frosted glass (the browse bar). Higher alpha = more solid. */
    glassTint: string;
    tint: string;
    destructive: string;
    disabled: string;
    /** Solid buttons (dark in light mode, light in dark mode). */
    button: string;
    buttonText: string;
    /** Pressed / long-pressed row. */
    highlight: string;
    /** Dims what's behind a dialog. */
    scrim: string;
    /** Code previews. */
    codeText: string;
    codeGutter: string;
    tableAltRow: string;
    shadow: string;
};

export const lightColors: Colors = {
    background: "#FFFFFF",
    backgroundGradient: "linear-gradient(to bottom, #FFFFFF, #F2F2F7)",
    secondaryBackground: "#F2F2F7",
    surface: "#FFFFFF",
    surfaceBorder: "transparent",
    text: "#000000",
    textSecondary: "#6C6C70",
    textTertiary: "#8E8E93",
    separator: "#C7C7CC",
    hairline: "#E5E5EA",
    glassTint: "rgba(255, 255, 255, 0.4)",
    tint: "#2673ef", // old tint: 007AFF
    destructive: "#D70015",
    disabled: "#C7C7CC",
    button: "#252525",
    buttonText: "#FFFFFF",
    highlight: "rgba(0, 0, 0, 0.08)",
    scrim: "rgba(0, 0, 0, 0.3)",
    codeText: "#1C1C1E",
    codeGutter: "#AEAEB2",
    tableAltRow: "#FAFAFC",
    shadow: "#000000",
};

export const darkColors: Colors = {
    background: "#2e2e2e",
    backgroundGradient: "linear-gradient(to bottom, #2e2e2e, #1c1c1c)",
    secondaryBackground: "#1C1C1E",
    surface: "#1C1C1E",
    surfaceBorder: "#38383A",
    text: "#FFFFFF",
    textSecondary: "#98989F",
    textTertiary: "#8E8E93",
    separator: "#484848",
    hairline: "#2C2C2E",
    glassTint: "rgba(26, 26, 26, 0.4)",
    tint: "#9fc4ff", // old tint: #0A84FF
    destructive: "#FF453A",
    disabled: "#48484A",
    button: "#F2F2F7",
    buttonText: "#000000",
    highlight: "rgba(255, 255, 255, 0.12)",
    scrim: "rgba(0, 0, 0, 0.55)",
    codeText: "#E5E5EA",
    codeGutter: "#636366",
    tableAltRow: "#111113",
    shadow: "#000000",
};

/** True while the app is showing its dark theme. */
export function useIsDark(): boolean {
    return useColorScheme() === "dark";
}

export function useColors(): Colors {
    return useIsDark() ? darkColors : lightColors;
}

// Styles are built once per factory and palette, then reused.
const styleCache = new WeakMap<object, Map<Colors, unknown>>();

/**
 * Styles for the current theme. `factory` returns StyleSheet.create({...}) and
 * must be defined at module level (not inside the component), so it runs only
 * twice: once for light, once for dark.
 *
 *   const makeStyles = (c: Colors) => StyleSheet.create({ title: { color: c.text } });
 *   const styles = useThemedStyles(makeStyles);
 */
export function useThemedStyles<T>(factory: (c: Colors) => T): T {
    const colors = useColors();
    return useMemo(() => {
        let byPalette = styleCache.get(factory);
        if (!byPalette) styleCache.set(factory, (byPalette = new Map()));
        if (!byPalette.has(colors)) byPalette.set(colors, factory(colors));
        return byPalette.get(colors) as T;
    }, [factory, colors]);
}
