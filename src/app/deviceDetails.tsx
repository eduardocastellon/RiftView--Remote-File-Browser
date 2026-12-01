// Device details: a modal opened by long-pressing a device in the Devices tab
// (components/deviceEntry.tsx). Shows what's saved about the host and lets
// the user forget it.
//
//   router.push({ pathname: "/deviceDetails", params: { id: host.deviceId } })

import { Text } from "@/components/themed";
import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { Alert, ScrollView, StyleSheet, TouchableOpacity, View } from "react-native";
import { hostDeviceType, hostDisplayName, type HostRecord } from "../../data/hosts";
import { forgetHost, getHost } from "../api/devices";
import { formatDate } from "../components/fileEntry";
import { useFontSize } from "../hooks/font-size";
import { useThemedStyles, type Colors } from "../theme/colors";

const capitalizeFirst = (str: string | null | undefined) =>
    str ? str.charAt(0).toUpperCase() + str.slice(1) : "Not Found";

export default function DeviceDetails() {
    const styles = useThemedStyles(makeStyles);
    const font_size = useFontSize();
    const { id } = useLocalSearchParams<{ id: string }>();
    /** undefined = loading, null = not saved (any more). */
    const [host, setHost] = useState<HostRecord | null | undefined>(undefined);
    const [forgetting, setForgetting] = useState(false);

    useEffect(() => {
        getHost(id).then(setHost).catch(() => setHost(null));
    }, [id]);

    function confirmForget() {
        if (!host) return;
        Alert.alert(
            `Forget ${hostDisplayName(host)}?`,
            "This phone deletes its key for this machine. To connect again you'll need to pair again.",
            [
                { text: "Cancel", style: "cancel" },
                {
                    text: "Forget",
                    style: "destructive",
                    onPress: async () => {
                        setForgetting(true);
                        try {
                            await forgetHost(host);
                        } finally {
                            router.back(); // the Devices tab reloads its list on focus
                        }
                    },
                },
            ],
        );
    }

    if (host === undefined) return <View style={styles.screen} />;
    if (host === null) {
        return (
            <View style={[styles.screen, styles.center]}>
                <Text style={{ fontSize: font_size }}>This device is no longer saved.</Text>
            </View>
        );
    }

    const rows: [label: string, value: string][] = [
        ["Device name", hostDisplayName(host)],
        ...(host.alias && host.hostName ? [["Name on the machine", host.hostName] as [string, string]] : []),
        ["Device identifier", host.deviceId],
        ["Device address", `${host.address}:${host.port}`],
        ["Device type", capitalizeFirst(hostDeviceType(host))],
        ["Operating system", capitalizeFirst(host.hostOs)],
        ["Architecture", host.hostArch ?? "Not Found"],
        ["Paired", formatDate(host.pairedAtMs)],
        ["Last connected", host.lastConnectedAtMs ? formatDate(host.lastConnectedAtMs) : "Never"],
    ];

    return (
        <ScrollView
            style={styles.screen}
            contentContainerStyle={styles.content}
            // The modal's header is see-through and the page starts under it:
            // let iOS inset the content below it (React Native's default is "never").
            contentInsetAdjustmentBehavior="automatic"
        >
            <View style={styles.section}>
                {rows.map(([label, value], i) => (
                    <View key={label} style={[styles.row, i > 0 && styles.rowDivider]}>
                        <Text style={styles.label}>{label}</Text>
                        <Text style={{ fontSize: font_size }} selectable>{value}</Text>
                    </View>
                ))}
            </View>

            <TouchableOpacity
                style={styles.forget}
                onPress={confirmForget}
                disabled={forgetting}
                accessibilityRole="button"
            >
                <Text style={[styles.forgetText, { fontSize: font_size }]}>
                    {forgetting ? "Forgetting…" : "Forget this device"}
                </Text>
            </TouchableOpacity>
        </ScrollView>
    );
}

const makeStyles = (c: Colors) => StyleSheet.create({
    screen: {
        flex: 1,
    },
    center: {
        justifyContent: "center",
        alignItems: "center",
        padding: 20,
    },
    content: {
        padding: 20,
        gap: 24,
    },
    section: {
        // backgroundColor: c.secondaryBackground,
        // borderRadius: 12,
        // paddingHorizontal: 16,
    },
    row: {
        paddingVertical: 12,
        gap: 2,
    },
    rowDivider: {
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: c.separator,
    },
    label: {
        color: c.textSecondary,
    },
    forget: {
        backgroundColor: c.secondaryBackground,
        borderRadius: 12,
        paddingVertical: 14,
        alignItems: "center",
    },
    forgetText: {
        color: c.destructive,
    },
});
