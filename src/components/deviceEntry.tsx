import { Image, StyleSheet, TouchableOpacity, View } from "react-native";
import { Text } from "./themed";
import { useFontSize } from "../hooks/font-size";
import { useThemedStyles, type Colors } from "../theme/colors";

type Props = {
    /** The host's display name: the user's alias, else the host's own name. */
    name: string;
    /** "address:port", shown under the name. */
    address: string;
    onPress?: () => void;
};

export default function DeviceEntry({ name, address, onPress }: Props){
    const styles = useThemedStyles(makeStyles);
    const font_size = useFontSize();
    return(
        <TouchableOpacity style={styles.container} onPress={onPress}>
            <Image source={require("@/assets/icons/devices.png")} style={styles.img}/>
            <View>
                <Text style={{ fontSize: font_size }}>{name}</Text>
                <Text style={styles.address}>{address}</Text>
            </View>
        </TouchableOpacity>
    );
};

const makeStyles = (c: Colors) => StyleSheet.create({
    container: {
        flexDirection: "row",
        alignItems: "center",
        gap: 15,
        borderWidth: 1,
        borderColor: c.text,
        width: "100%",
        padding: 5,
    },
    address: {
        color: c.textSecondary,
    },
    img: {
        width: 40,
        height: 40,
        tintColor: c.text,
    }
})
