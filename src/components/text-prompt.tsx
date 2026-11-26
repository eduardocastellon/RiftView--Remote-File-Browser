// A small dialog with one text field (Rename, New folder). Alert.prompt is
// iOS-only, so this works the same on both platforms.

import { useState } from "react";
import {
    KeyboardAvoidingView,
    Modal,
    Platform,
    Pressable,
    StyleSheet,
    TouchableOpacity,
    View,
} from "react-native";
import { Text, TextInput } from "./themed";
import { useFontSize } from "../hooks/font-size";
import { useThemedStyles, type Colors } from "../theme/colors";

export type TextPromptOptions = {
    title: string;
    message?: string;
    initialValue?: string;
    placeholder?: string;
    confirmLabel?: string;
    /** Returns an error message to show, or null if the value is fine. */
    validate?: (value: string) => string | null;
    /** Select the name without its extension (rename "photo.jpg" → selects "photo"). */
    selectBaseName?: boolean;
};

type Props = TextPromptOptions & {
    onSubmit: (value: string) => void;
    onCancel: () => void;
};

export default function TextPrompt({
    title,
    message,
    initialValue = "",
    placeholder,
    confirmLabel = "OK",
    validate,
    selectBaseName,
    onSubmit,
    onCancel,
}: Props) {
    const styles = useThemedStyles(makeStyles);
    const font_size = useFontSize();
    const [value, setValue] = useState(initialValue);
    const [error, setError] = useState<string | null>(null);

    const dot = initialValue.lastIndexOf(".");
    const initialSelection =
        selectBaseName && dot > 0 ? { start: 0, end: dot } : { start: 0, end: initialValue.length };
    const [selection, setSelection] = useState<{ start: number; end: number } | undefined>(initialSelection);

    function submit() {
        const problem = validate?.(value) ?? null;
        if (problem) {
            setError(problem);
            return;
        }
        onSubmit(value);
    }

    return (
        <Modal transparent visible animationType="fade" onRequestClose={onCancel}>
            <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={styles.center}>
                <Pressable style={styles.backdrop} onPress={onCancel} accessibilityLabel="Cancel" />
                <View style={styles.card}>
                    <Text style={[styles.title, { fontSize: font_size + 1 }]}>{title}</Text>
                    {message ? <Text style={styles.message}>{message}</Text> : null}
                    <TextInput
                        style={[styles.input, { fontSize: font_size }]}
                        value={value}
                        onChangeText={(v) => {
                            setValue(v);
                            setError(null);
                        }}
                        // Only apply the initial selection; let the user move the cursor after.
                        selection={selection}
                        onSelectionChange={() => setSelection(undefined)}
                        placeholder={placeholder}
                        autoFocus
                        autoCapitalize="none"
                        autoCorrect={false}
                        returnKeyType="done"
                        onSubmitEditing={submit}
                    />
                    {error ? <Text style={styles.error}>{error}</Text> : null}
                    <View style={styles.buttons}>
                        <TouchableOpacity style={styles.button} onPress={onCancel} accessibilityRole="button">
                            <Text style={[styles.cancel, { fontSize: font_size }]}>Cancel</Text>
                        </TouchableOpacity>
                        <TouchableOpacity style={styles.button} onPress={submit} accessibilityRole="button">
                            <Text style={[styles.confirm, { fontSize: font_size }]}>{confirmLabel}</Text>
                        </TouchableOpacity>
                    </View>
                </View>
            </KeyboardAvoidingView>
        </Modal>
    );
}

const makeStyles = (c: Colors) => StyleSheet.create({
    center: {
        flex: 1,
        justifyContent: "center",
        alignItems: "center",
        padding: 24,
    },
    backdrop: {
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: c.scrim,
    },
    card: {
        width: "100%",
        maxWidth: 360,
        backgroundColor: c.surface,
        borderRadius: 14,
        padding: 20,
        gap: 12,
    },
    title: {
        fontWeight: "600",
        textAlign: "center",
    },
    message: {
        color: c.textSecondary,
        textAlign: "center",
    },
    input: {
        borderWidth: 1,
        borderColor: c.separator,
        borderRadius: 8,
        paddingHorizontal: 12,
        paddingVertical: 10,
    },
    error: {
        color: c.destructive,
    },
    buttons: {
        flexDirection: "row",
        justifyContent: "flex-end",
        gap: 8,
    },
    button: {
        paddingHorizontal: 12,
        paddingVertical: 8,
    },
    cancel: {
        color: c.tint,
    },
    confirm: {
        color: c.tint,
        fontWeight: "600",
    },
});
