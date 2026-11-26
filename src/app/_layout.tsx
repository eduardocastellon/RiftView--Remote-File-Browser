// Must load before anything uses crypto.getRandomValues (device keys, SPAKE2).
import "react-native-get-random-values";

import { DarkTheme, DefaultTheme, Stack, ThemeProvider } from "expo-router";
import { useMemo } from "react";
import { AppLockProvider } from "../hooks/app-lock";
import { FontSizeProvider } from "../hooks/font-size";
import { HiddenFilesProvider } from "../hooks/hidden-files";
import { ThemePreferenceProvider } from "../hooks/theme";
import { useColors, useIsDark } from "../theme/colors";

export default function RootLayout() {
  return (
    <ThemePreferenceProvider>
      <NavigationTheme>
        <AppStack />
      </NavigationTheme>
    </ThemePreferenceProvider>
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
    <Stack>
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
