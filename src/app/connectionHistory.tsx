import { StyleSheet } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

export default function ConnectionHistory(){
    return(
        <SafeAreaProvider>
            <SafeAreaView style={styles.content}>
                {/* <Text>This page will display the connection history</Text> */}
                {/* This page serves as testing ground for new components */}
            </SafeAreaView>
        </SafeAreaProvider>
    );
}
const styles = StyleSheet.create({
    content: {
        flex: 1,
        // padding: 20,
    },
});