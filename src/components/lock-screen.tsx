import { Modal, StyleSheet, TouchableOpacity, View } from "react-native";
import { Text } from "./themed";
import { useFontSize } from "../hooks/font-size";
import { useThemedStyles, type Colors } from "../theme/colors";

type Props = {
    visible: boolean;
    /** e.g. "Face ID"; empty if the phone has no lock set up. */
    methodLabel: string;
    error: string | null;
    onUnlock: () => void;
};

/**
 * Covers the whole app while it's locked. A Modal (not a plain View) so it
 * also sits above native sheets like "Connect to a machine".
 */
export default function LockScreen({ visible, methodLabel, error, onUnlock }: Props) {
    const styles = useThemedStyles(makeStyles);
    const font_size = useFontSize();
    return (
        <Modal visible={visible} animationType="fade" presentationStyle="fullScreen" onRequestClose={() => {}}>
            <View style={styles.container}>
                <Text style={[styles.title, { fontSize: font_size + 6 }]}>RiftView is locked</Text>
                {error && <Text style={[styles.error, { fontSize: font_size }]}>{error}</Text>}
                <TouchableOpacity style={styles.button} onPress={onUnlock}>
                    <Text style={[styles.buttonText, { fontSize: font_size }]}>
                        {methodLabel ? `Unlock with ${methodLabel}` : "Unlock"}
                    </Text>
                </TouchableOpacity>
            </View>
        </Modal>
    );
}

const makeStyles = (c: Colors) => StyleSheet.create({
    container: {
        flex: 1,
        justifyContent: "center",
        alignItems: "center",
        gap: 20,
        padding: 20,
        backgroundColor: c.background,
        backgroundImage: c.backgroundGradient,
    },
    title: {
        fontWeight: "bold",
    },
    error: {
        color: c.destructive,
        textAlign: "center",
    },
    button: {
        backgroundColor: c.button,
        paddingHorizontal: 20,
        paddingVertical: 10,
        borderRadius: 5,
    },
    buttonText: {
        color: c.buttonText,
    },
});
