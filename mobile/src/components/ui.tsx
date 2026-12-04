import { Image } from "expo-image";
import { useState, type ReactNode } from "react";
import { ActivityIndicator, Modal, Pressable, StyleSheet, Text, View, type StyleProp, type TextProps, type ViewStyle } from "react-native";
import type { UserDTO } from "@shared/types";
import { media } from "@/lib/api";
import { BRAND, useTheme } from "@/lib/theme";

export function T({ muted, bold, size = 15, color, style, ...rest }: TextProps & { muted?: boolean; bold?: boolean; size?: number; color?: string }) {
  const { c } = useTheme();
  return <Text {...rest} style={[{ color: color ?? (muted ? c.muted : c.text), fontSize: size, lineHeight: size * 1.35, fontWeight: bold ? "600" : "400" }, style]} />;
}

export function Button({ label, onPress, disabled, kind = "primary", style }: { label: string; onPress: () => void; disabled?: boolean; kind?: "primary" | "plain"; style?: StyleProp<ViewStyle> }) {
  const { c } = useTheme();
  const primary = kind === "primary";
  return (
    <Pressable accessibilityRole="button" aria-disabled={disabled} disabled={disabled} onPress={onPress} style={({ pressed }) => [s.button, primary ? { backgroundColor: c.button } : { borderWidth: 1, borderColor: c.line }, { opacity: disabled ? 0.45 : pressed ? 0.8 : 1 }, style]}>
      <T bold color={primary ? c.onButton : c.text}>{label}</T>
    </Pressable>
  );
}

export function Avatar({ user, size = 42 }: { user: Pick<UserDTO, "avatarUrl" | "displayName">; size?: number }) {
  const { c } = useTheme();
  const [failed, setFailed] = useState(false);
  const box = { width: size, height: size, borderRadius: size / 2, backgroundColor: c.subtle };
  if (user.avatarUrl && !failed) return <Image source={media(user.avatarUrl)} style={box} onError={() => setFailed(true)} accessibilityIgnoresInvertColors alt="" />;
  return <View style={[box, s.center]}><T bold size={size * 0.42}>{user.displayName.trim()[0]?.toUpperCase() ?? "?"}</T></View>;
}

export function Loading() {
  const { c } = useTheme();
  return <View style={s.state}><ActivityIndicator color={c.muted} accessibilityLabel="Loading" /></View>;
}
export function Message({ title, body, action }: { title: string; body?: string; action?: ReactNode }) {
  return (
    <View style={s.state}>
      <T bold size={18} style={s.text}>{title}</T>
      {body ? <T muted style={s.text}>{body}</T> : null}
      {action}
    </View>
  );
}

export interface Choice {
  label: string;
  danger?: boolean;
  onPress: () => void;
}
/** Choices rising from the bottom of the screen. */
export function Sheet({ title, choices, onClose }: { title?: string; choices: Choice[]; onClose: () => void }) {
  const { c } = useTheme();
  return (
    <Modal transparent animationType="fade" visible onRequestClose={onClose}>
      <Pressable accessibilityLabel="Close" style={s.shade} onPress={onClose} />
      <View style={[s.sheet, { backgroundColor: c.card }]}>
        {title ? <T bold size={17} style={{ padding: 14 }}>{title}</T> : null}
        {[...choices, { label: "Cancel", onPress: () => {} }].map((x: Choice) => (
          <Pressable key={x.label} accessibilityRole="button" onPress={() => { onClose(); x.onPress(); }} style={({ pressed }) => [s.choice, pressed && { backgroundColor: c.subtle }]}>
            <T color={x.danger ? c.danger : undefined}>{x.label}</T>
          </Pressable>
        ))}
      </View>
    </Modal>
  );
}

export function VerifiedMark() {
  return <View accessibilityLabel="Verified institution" style={s.verified}><Text style={{ color: "#fff", fontSize: 10, fontWeight: "700" }}>✓</Text></View>;
}

const s = StyleSheet.create({
  button: { minHeight: 46, borderRadius: 13, paddingHorizontal: 20, alignItems: "center", justifyContent: "center" },
  center: { alignItems: "center", justifyContent: "center" },
  state: { padding: 32, gap: 10, alignItems: "center", justifyContent: "center" },
  text: { textAlign: "center", maxWidth: 320 },
  shade: { flex: 1, backgroundColor: "rgba(0,0,0,0.35)" },
  sheet: { borderTopLeftRadius: 22, borderTopRightRadius: 22, padding: 10, paddingBottom: 34, width: "100%", maxWidth: 640, alignSelf: "center" },
  choice: { minHeight: 50, justifyContent: "center", paddingHorizontal: 14, borderRadius: 12 },
  verified: { width: 15, height: 15, borderRadius: 8, backgroundColor: BRAND, alignItems: "center", justifyContent: "center" },
});
