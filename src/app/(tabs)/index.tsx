// tab
// aligned: center
// icon: /assets/icons/devices.png

import DeviceEntry from "@/components/deviceEntry";
import { router, useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { Image, ScrollView, StyleSheet, TouchableOpacity } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { hostDeviceType, hostDisplayName, listHosts, type HostRecord } from "../../../data/hosts";
import { useTabBarSpace } from "../../components/floatingTabBar";
import { Text } from "../../components/themed";
import { useFontSize } from "../../hooks/font-size";
import { useThemedStyles, type Colors } from "../../theme/colors";

export default function Index() {
    const styles = useThemedStyles(makeStyles);
  const font_size = useFontSize();
  const tabBarSpace = useTabBarSpace();
  // Get list of saved devices
  const [deviceList, setDeviceList] = useState<HostRecord[]>([]);

  // Reload whenever this tab comes back into view (e.g. after pairing).
  useFocusEffect(
    useCallback(() => {
      listHosts().then(setDeviceList);
    }, []),
  );

  return (
    <SafeAreaProvider>
      {deviceList.length > 0 ? (
        // if there are devices, show
        // No bottom edge: the list scrolls under the floating tab bar.
        <SafeAreaView style={styles.container} edges={["top", "left", "right"]}>
          <ScrollView contentContainerStyle={[styles.list, { paddingBottom: tabBarSpace }]}>
            {deviceList.map((host) => (
              <DeviceEntry
                key={host.deviceId}
                name={hostDisplayName(host)}
                address={`${host.address}:${host.port}`}
                deviceType={hostDeviceType(host)}
                onPress={() => router.push({ pathname: "/session/browse", params: { id: host.deviceId } })}
                onLongPress={() => router.push({ pathname: "/deviceDetails", params: { id: host.deviceId } })}
              />
            ))}
          </ScrollView>
        </SafeAreaView>
      ) : (
        // if no devices, show
        <SafeAreaView style={styles.noDeviceContainer}>
          <Image source={require("../../../assets/icons/nodevicesfound.png")} style={styles.noDeviceImg}/>
          <Text style={{fontSize: font_size, textAlign: "center"}}>No devices found.</Text>
          <Text style={{fontSize: font_size, marginTop: -15}}>Let's add one</Text>
          <TouchableOpacity onPress={() => router.push("/addDevice")}>
            <Image source={require("../../../assets/icons/add.png")} style={styles.addDevice}/>
          </TouchableOpacity>
        </SafeAreaView>
      )}
      
    </SafeAreaProvider>
  );
}

const makeStyles = (c: Colors) => StyleSheet.create({
  // No alignItems: "center" here — that would shrink the ScrollView (and the
  // device rows inside it) to the width of their content.
  container: {
    flex: 1,
    padding: 20,
  },
  list: {
    gap: 10,
  },
  noDeviceContainer: {
    flex: 1,
    flexDirection: "column",
    justifyContent: "center",
    alignItems: "center",
    gap: 30,
  },
  noDeviceImg: {
    width: 60,
    height: 60,
    tintColor: c.text,
  },
  addDevice: {
    width: 50,
    height: 50,
    tintColor: c.text,
  }
});
