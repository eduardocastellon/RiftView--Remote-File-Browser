// A browsing session with one host. Two kinds of page share its state:
//   /session/browse?id=<deviceId>&share=…&path=…   folders, with the bottom bar (browse/_layout.tsx)
//   /session/filePrev?…                            file preview, its own page without the bar
//
// This layout stays mounted while the user moves between folders, so the
// bottom bar, the back/forward history, transfers and a pending move persist.
// Leaving the session (End connection) unmounts it: transfers pause and the
// app logs out.
//
// While the session is open, a WebSocket tells open folders when they change
// on the host (api/events.ts), so they refresh by themselves.
//
// Providers, outermost first:
//   history (back/forward, search) → session info (host, permissions, shares)
//   → transfers (uploads, downloads, move jobs) → file actions (what the menus do)

import { Stack, useGlobalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { getHost } from "../../../data/hosts";
import { logout } from "../../api/auth";
import { startLiveUpdates } from "../../api/events";
import { FileActionsProvider } from "../../hooks/file-actions";
import { SessionHistoryProvider } from "../../hooks/session-history";
import { SessionInfoProvider } from "../../hooks/session-info";
import { TransfersProvider } from "../../hooks/transfers";
import { useColors } from "../../theme/colors";

export default function SessionLayout() {
    const params = useGlobalSearchParams<{ id: string }>();
    // The host is fixed for the whole session: read it once on entry.
    const [deviceId] = useState(() => params.id);
    const c = useColors();

    // Live folder updates for the whole session; then, when the user leaves,
    // close that connection and end the session on the host.
    useEffect(() => {
        let stopLive: (() => void) | null = null;
        let left = false;
        getHost(deviceId).then((host) => {
            if (host && !left) stopLive = startLiveUpdates(host);
        });
        return () => {
            left = true;
            stopLive?.();
            getHost(deviceId).then((host) => host && logout(host));
        };
    }, [deviceId]);

    return (
        <SessionHistoryProvider deviceId={deviceId}>
            <SessionInfoProvider deviceId={deviceId}>
                <TransfersProvider>
                    <FileActionsProvider>
                        <Stack screenOptions={{ contentStyle: { backgroundImage: c.backgroundGradient } }}>
                            {/* Folders: their own stack, headers and bottom bar. */}
                            <Stack.Screen name="browse" options={{ headerShown: false }} />
                            {/* Preview: covers the browse layout (so no bar); back button + swipe return. */}
                            <Stack.Screen name="filePrev" options={{ headerBackButtonDisplayMode: "minimal" }} />
                        </Stack>
                    </FileActionsProvider>
                </TransfersProvider>
            </SessionInfoProvider>
        </SessionHistoryProvider>
    );
}
