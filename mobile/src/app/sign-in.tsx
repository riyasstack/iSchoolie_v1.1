import { Image } from "expo-image";
import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Button, T } from "@/components/ui";
import { errorMessage } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useTheme } from "@/lib/theme";

export default function SignIn() {
  const { c } = useTheme();
  const { signIn } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const start = async () => {
    setBusy(true);
    setError("");
    try {
      await signIn();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SafeAreaView style={[s.page, { backgroundColor: c.canvas }]}>
      <View style={s.middle}>
        <Image source={require("../../assets/icon.png")} style={s.icon} alt="iSchoolie" />
        <T bold size={30} accessibilityRole="header">iSchoolie</T>
        <T muted size={17}>Learn. Teach. Connect. Grow.</T>
      </View>
      {error ? <T color={c.danger} accessibilityLiveRegion="polite" style={{ textAlign: "center" }}>{error}</T> : null}
      <Button label={busy ? "Opening…" : "Log in or sign up"} disabled={busy} onPress={() => void start()} />
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  page: { flex: 1, padding: 24, gap: 14, width: "100%", maxWidth: 480, alignSelf: "center" },
  middle: { flex: 1, alignItems: "center", justifyContent: "center", gap: 8 },
  icon: { width: 92, height: 92, borderRadius: 22, marginBottom: 8 },
});
