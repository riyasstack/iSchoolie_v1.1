import Ionicons from "@expo/vector-icons/Ionicons";
import { useRouter } from "expo-router";
import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Timeline } from "@/components/timeline";
import { T } from "@/components/ui";
import { useTheme } from "@/lib/theme";

export default function Feed() {
  const { c } = useTheme();
  const router = useRouter();
  const [tab, setTab] = useState<"home" | "latest">("home");
  return (
    <View style={{ flex: 1 }}>
      <View accessibilityRole="tablist" style={[s.tabs, { backgroundColor: c.canvas }]}>
        {(["home", "latest"] as const).map((k) => (
          <Pressable key={k} accessibilityRole="tab" aria-selected={tab === k} onPress={() => setTab(k)} style={[s.tab, tab === k && { backgroundColor: c.card }]}>
            <T bold={tab === k} muted={tab !== k}>{k === "home" ? "For you" : "Latest"}</T>
          </Pressable>
        ))}
      </View>
      <Timeline key={tab} path={`/timeline/${tab}`} empty="Follow people to fill your feed" />
      <Pressable accessibilityRole="button" accessibilityLabel="New post" onPress={() => router.push("/compose")} style={[s.fab, { backgroundColor: c.button }]}>
        <Ionicons name="create-outline" size={25} color={c.onButton} />
      </Pressable>
    </View>
  );
}

const s = StyleSheet.create({
  tabs: { flexDirection: "row", gap: 6, paddingHorizontal: 12, paddingTop: 8, width: "100%", maxWidth: 640, alignSelf: "center" },
  tab: { flex: 1, minHeight: 40, alignItems: "center", justifyContent: "center", borderRadius: 12 },
  fab: { position: "absolute", right: 18, bottom: 18, width: 56, height: 56, borderRadius: 18, alignItems: "center", justifyContent: "center" },
});
