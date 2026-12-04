import Ionicons from "@expo/vector-icons/Ionicons";
import { Tabs } from "expo-router";
import { useTheme } from "@/lib/theme";

export default function TabsLayout() {
  const { c } = useTheme();
  return (
    <Tabs screenOptions={{ tabBarActiveTintColor: c.text, tabBarInactiveTintColor: c.muted }}>
      <Tabs.Screen name="index" options={{ title: "Feed", tabBarIcon: ({ focused }) => <Ionicons name="home-outline" size={23} color={focused ? c.text : c.muted} /> }} />
      <Tabs.Screen name="me" options={{ title: "Profile", tabBarIcon: ({ focused }) => <Ionicons name="person-outline" size={23} color={focused ? c.text : c.muted} /> }} />
    </Tabs>
  );
}
