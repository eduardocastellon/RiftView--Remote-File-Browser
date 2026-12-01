import { Image, StyleSheet, TouchableOpacity, View } from "react-native";
import type { HostDeviceType } from "../../data/hosts";
import { useFontSize } from "../hooks/font-size";
import { useThemedStyles, type Colors } from "../theme/colors";
import { Text } from "./themed";

const ICONS = {
    desktop: require("@/assets/icons/desktop.png"),
    mobile: require("@/assets/icons/mobile.png"),
};

type Props = {
    /** The host's display name: the user's alias, else the host's own name. */
    name: string;
    /** "address:port", shown under the name. */
    address: string;
    /** Picks the icon. Missing or unknown = desktop. */
    deviceType?: HostDeviceType;
    onPress?: () => void;
    /** Long press: the device's details (app/deviceDetails.tsx). */
    onLongPress?: () => void;
};

export default function DeviceEntry({ name, address, deviceType, onPress, onLongPress }: Props){
    const styles = useThemedStyles(makeStyles);
    const font_size = useFontSize();
    
    const capitalizeFirst = (str: string | undefined) =>
        str ? str.charAt(0).toUpperCase() + str.slice(1) : "Not Found";

    return(
        <TouchableOpacity style={styles.container} onPress={onPress} onLongPress={onLongPress} delayLongPress={350}>
            <Image source={ICONS[deviceType ?? "desktop"] ?? ICONS.desktop} style={styles.img}/>
            <View>
                <Text style={{ fontSize: font_size }}>{name}</Text>
                <Text style={styles.address}>{capitalizeFirst(deviceType)}</Text>
                {/* <Text style={styles.address}>{address}</Text> */}
            </View>
        </TouchableOpacity>
    );
};

const makeStyles = (c: Colors) => StyleSheet.create({
    container: {
        flexDirection: "row",
        alignItems: "center",
        gap: 15,
        // borderWidth: 1,
        // borderColor: c.text,
        width: "100%",
        padding: 5,
    },
    address: {
        color: c.textSecondary,
    },
    img: {
        width: 40,
        height: 40,
        // tintColor: c.text,
    }
})
