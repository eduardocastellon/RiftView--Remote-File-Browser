// Must load before anything uses crypto.getRandomValues (device keys, SPAKE2).
import "react-native-get-random-values";

import { DarkTheme, DefaultTheme, Stack, ThemeProvider } from "expo-router";
import * as ScreenOrientation from "expo-screen-orientation";
import { useMemo } from "react";
import { StyleSheet } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { enforceCacheCap } from "../api/cache";
import { AppLockProvider } from "../hooks/app-lock";
import { FontSizeProvider } from "../hooks/font-size";
import { HiddenFilesProvider } from "../hooks/hidden-files";
import { ThemePreferenceProvider } from "../hooks/theme";
import { useColors, useIsDark } from "../theme/colors";

// The app is portrait. Landscape is allowed in the app config only so the video
// player's fullscreen can turn the phone (components/preview/videoPlayer.tsx).
ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP).catch(() => {});

// Trim the cache to its cap (1 GB) once the app has started (api/cache.ts).
setTimeout(() => enforceCacheCap(), 5000);

export default function RootLayout() {
  return (
    // Gesture Handler gestures (e.g. components/slider.tsx) only work inside this.
    <GestureHandlerRootView style={StyleSheet.absoluteFill}>
      <ThemePreferenceProvider>
        <NavigationTheme>
          <AppStack />
        </NavigationTheme>
      </ThemePreferenceProvider>
    </GestureHandlerRootView>
  );
}

/** Headers, tab bar and screen backgrounds follow the light/dark theme. */
function NavigationTheme({ children }: { children: React.ReactNode }) {
  const dark = useIsDark();
  const c = useColors();
  const theme = useMemo(() => {
    const base = dark ? DarkTheme : DefaultTheme;
    return {
      ...base,
      colors: { ...base.colors, primary: c.tint, background: c.background, card: c.background, text: c.text, border: c.separator },
    };
  }, [dark, c]);
  return <ThemeProvider value={theme}>{children}</ThemeProvider>;
}

function AppStack() {
  const c = useColors();
  return (
    <FontSizeProvider>
    <AppLockProvider>
    <HiddenFilesProvider>
    <Stack screenOptions={{ contentStyle: { backgroundImage: c.backgroundGradient } }}>
      <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
      <Stack.Screen
        name="addDevice"
        options={{
          presentation: "formSheet",
          sheetAllowedDetents: "fitToContents",
          sheetGrabberVisible: true,
          title: "Connect to a machine",
          contentStyle: { backgroundColor: c.background },
        }}
      />
      <Stack.Screen
        // Long press on a device in the Devices tab: its details and "Forget".
        name="deviceDetails"
        options={{ presentation: "modal", title: "Device Details" }}
      />
      <Stack.Screen
        name="connectionHistory"
        options={{ title: "Connection History", headerBackButtonDisplayMode: "minimal" }}
      />
      <Stack.Screen
        name="session"
        // The session has its own stack and headers (session/_layout.tsx).
        // No swipe back to the device list (leave via the bar's Exit); swiping
        // between folders inside the session still works.
        options={{ headerShown: false, gestureEnabled: false }}
      />
    </Stack>
    </HiddenFilesProvider>
    </AppLockProvider>
    </FontSizeProvider>
  );
}
