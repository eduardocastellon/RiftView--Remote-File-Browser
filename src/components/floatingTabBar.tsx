// The tab bar (Settings · Devices · Add) as a frosted glass pill floating above
// the bottom of the screen, like the browse bar (components/browseBar.tsx).
//
//   <Tabs screenOptions={{ ...floatingTabBarOptions(insets), tabBarBackground: () => <TabBarGlass /> }}>
//
// Pages scroll under the pill: pad their content with useTabBarSpace().

import { BlurView } from "@sbaiahmed1/react-native-blur";
import { StyleSheet, View } from "react-native";
import { useSafeAreaInsets, type EdgeInsets } from "react-native-safe-area-context";
import { useColors, useIsDark, useThemedStyles, type Colors } from "../theme/colors";

export const TAB_BAR_HEIGHT = 64;
/** Space between the pill and the home indicator / screen bottom. */
const BOTTOM_MARGIN = 12;
const SIDE_MARGIN = 16;

/** Bottom padding for a tab page's scroll content, so its end clears the pill. */
export function useTabBarSpace(): number {
    const insets = useSafeAreaInsets();
    return insets.bottom + BOTTOM_MARGIN + TAB_BAR_HEIGHT + 12;
}

/** Tabs screenOptions that float the bar as a pill. */
export function floatingTabBarOptions(insets: EdgeInsets) {
    return {
        tabBarStyle: {
            position: "absolute",
            bottom: insets.bottom + BOTTOM_MARGIN,
            marginHorizontal: SIDE_MARGIN,
            height: TAB_BAR_HEIGHT,
            paddingTop: 6,
            paddingBottom: 6, // the pill sits above the home indicator, so no safe-area padding
            borderRadius: TAB_BAR_HEIGHT / 2,
            borderTopWidth: 0,
            backgroundColor: "transparent", // TabBarGlass draws it
            elevation: 0,
            // boxShadow: no background needed (the glass has none), not drawn under it.
            boxShadow: "0 4px 20px rgba(0, 0, 0, 0.12)",
        },
    } as const;
}

/** The pill's frosted glass: blur, the theme's glass tint and a hairline edge. */
export function TabBarGlass() {
    const styles = useThemedStyles(makeStyles);
    const c = useColors();
    const isDark = useIsDark();
    return (
        <View style={styles.glass}>
            <BlurView
                blurType={isDark ? "systemThinMaterialDark" : "systemThinMaterialLight"}
                blurAmount={20}
                reducedTransparencyFallbackColor={c.surface}
                style={StyleSheet.absoluteFill}
            />
            <View pointerEvents="none" style={styles.tint} />
        </View>
    );
}

const makeStyles = (c: Colors) => StyleSheet.create({
    glass: {
        ...StyleSheet.absoluteFill,
        borderRadius: TAB_BAR_HEIGHT / 2,
        overflow: "hidden", // round the blur's corners
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: c.surfaceBorder,
    },
    tint: {
        ...StyleSheet.absoluteFill,
        backgroundColor: c.glassTint,
    },
});
