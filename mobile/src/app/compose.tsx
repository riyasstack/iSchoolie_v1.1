import Ionicons from "@expo/vector-icons/Ionicons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import * as Crypto from "expo-crypto";
import { Image } from "expo-image";
import * as ImagePicker from "expo-image-picker";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { parsePostText } from "@shared/text";
import type { PostDTO } from "@shared/types";
import { Button, T } from "@/components/ui";
import { api, errorMessage, uploadPhoto, type Photo } from "@/lib/api";
import { seed } from "@/lib/posts";
import { useTheme } from "@/lib/theme";

export default function Compose() {
  const { replyTo, handle } = useLocalSearchParams<{ replyTo?: string; handle?: string }>();
  const { c } = useTheme();
  const router = useRouter();
  const qc = useQueryClient();
  const [text, setText] = useState("");
  const [photos, setPhotos] = useState<Photo[]>([]);
  // The same key on every retry, so a post sent over a bad connection never appears twice.
  const [clientKey] = useState(() => Crypto.randomUUID().replace(/-/g, ""));
  const parsed = parsePostText(text);
  const send = useMutation({
    mutationFn: async () => {
      const mediaIds: string[] = [];
      for (const p of photos) mediaIds.push((await uploadPhoto(p)).id);
      return api<PostDTO[]>("POST", "/posts", { items: [{ text, mediaIds, poll: null }], replyAudience: "EVERYONE", replyToId: replyTo ?? null, quotedPostId: null, clientKey });
    },
    onSuccess: (posts) => {
      seed(qc, posts);
      void qc.invalidateQueries({ queryKey: ["timeline"] });
      void qc.invalidateQueries({ queryKey: ["detail"] });
      if (replyTo) void qc.invalidateQueries({ queryKey: ["post", replyTo] });
      if (router.canGoBack()) router.back();
      else router.replace("/");
    },
  });
  const pick = async () => {
    const r = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], allowsMultipleSelection: true, selectionLimit: 4 - photos.length, quality: 0.8 });
    if (!r.canceled) setPhotos((p) => [...p, ...r.assets].slice(0, 4));
  };
  return (
    <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} keyboardVerticalOffset={90} style={{ flex: 1, backgroundColor: c.card }}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={s.page}>
        {handle ? <T muted>Replying to @{handle}</T> : null}
        <TextInput autoFocus multiline value={text} onChangeText={setText} accessibilityLabel="Post text" placeholder={replyTo ? "Write your reply" : "Share something with your campus…"} placeholderTextColor={c.muted} style={[s.input, { color: c.text }]} />
        <View style={s.photos}>
          {photos.map((p) => (
            <Pressable key={p.uri} accessibilityRole="button" accessibilityLabel="Remove photo" onPress={() => setPhotos((all) => all.filter((x) => x.uri !== p.uri))}>
              <Image source={p.uri} style={s.photo} alt="" />
              <View style={s.remove}><Ionicons name="close" size={15} color="#fff" /></View>
            </Pressable>
          ))}
        </View>
        {send.isError ? <T color={c.danger} accessibilityLiveRegion="polite">{errorMessage(send.error)}</T> : null}
      </ScrollView>
      <View style={[s.bar, { borderColor: c.line }]}>
        <Pressable accessibilityRole="button" accessibilityLabel="Add photos" disabled={photos.length >= 4} hitSlop={10} onPress={() => void pick()} style={{ opacity: photos.length >= 4 ? 0.4 : 1 }}><Ionicons name="image-outline" size={25} color={c.link} /></Pressable>
        <View style={{ flex: 1 }} />
        {parsed.remaining <= 40 ? <T color={parsed.remaining < 0 ? c.danger : c.muted}>{parsed.remaining}</T> : null}
        <Button label={send.isPending ? "Posting…" : replyTo ? "Reply" : "Post"} disabled={send.isPending || parsed.remaining < 0 || (parsed.empty && !photos.length)} onPress={() => send.mutate()} />
      </View>
    </KeyboardAvoidingView>
  );
}

const s = StyleSheet.create({
  page: { padding: 16, gap: 10, width: "100%", maxWidth: 640, alignSelf: "center" },
  input: { fontSize: 18, lineHeight: 25, minHeight: 130, textAlignVertical: "top", outlineWidth: 0, outlineStyle: "solid" },
  photos: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  photo: { width: 92, height: 92, borderRadius: 14 },
  remove: { position: "absolute", top: 5, right: 5, borderRadius: 12, padding: 3, backgroundColor: "rgba(0,0,0,0.6)" },
  bar: { flexDirection: "row", alignItems: "center", gap: 14, padding: 12, paddingBottom: 24, borderTopWidth: StyleSheet.hairlineWidth },
});
