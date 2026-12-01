// The folder browser inside a session: its own stack of folder screens with
// the bottom bar drawn once on top, so the bar persists while folders slide
// in and out. File previews (../filePrev.tsx) open outside this layout, over
// it, so they don't show the bar.

import { Stack } from "expo-router";
import { View } from "react-native";
import BrowseBar from "../../../components/browseBar";
import { useColors } from "../../../theme/colors";

export default function BrowseLayout() {
    const c = useColors();
    return (
        <View style={{ flex: 1 }}>
            {/* No header back button: the bottom bar handles back / forward. */}
            <Stack screenOptions={{ headerBackVisible: false, contentStyle: { backgroundImage: c.backgroundGradient } }} />
            <BrowseBar />
        </View>
    );
}
