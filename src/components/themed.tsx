// Text and TextInput that follow the light/dark theme. React Native's own
// default to black text, which disappears on a dark background, so import
// these instead of the react-native ones. A `color` in `style` still wins.

import type { Ref } from "react";
import {
    Text as RNText,
    TextInput as RNTextInput,
    type TextInputInstance,
    type TextInputProps,
    type TextProps,
} from "react-native";
import { useColors } from "../theme/colors";

export function Text({ style, ...props }: TextProps) {
    const c = useColors();
    return <RNText {...props} style={[{ color: c.text }, style]} />;
}

export function TextInput({
    style,
    placeholderTextColor,
    ref,
    ...props
}: TextInputProps & { ref?: Ref<TextInputInstance> }) {
    const c = useColors();
    return (
        <RNTextInput
            ref={ref}
            {...props}
            style={[{ color: c.text }, style]}
            placeholderTextColor={placeholderTextColor ?? c.textTertiary}
        />
    );
}
