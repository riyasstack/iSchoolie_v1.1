import Ionicons from "@expo/vector-icons/Ionicons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Image } from "expo-image";
import { useRouter } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { memo, useState, type ComponentProps } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { compactCount, relativeTime } from "@shared/format";
import { extractEntities } from "@shared/text";
import type { EntryContext, PostDTO } from "@shared/types";
import { api, API_URL, errorMessage, media } from "@/lib/api";
import { isPost, usePost, useToggle } from "@/lib/posts";
import { useTheme } from "@/lib/theme";
import { Avatar, Sheet, T, VerifiedMark } from "./ui";

/** The website's report reasons. */
const REASONS: [string, string][] = [["spam", "It’s spam or suspicious"], ["abusive", "It’s abusive or harmful"], ["sensitive_media", "It shows a sensitive photo or video"], ["self_harm", "It’s about self-harm or suicide"], ["misleading", "It’s misleading"]];

export const PostCard = memo(function PostCard({ id, context, focal }: { id: string; context?: EntryContext; focal?: boolean }) {
  const { data } = usePost(id);
  const { c } = useTheme();
  if (!data) return null;
  if (!isPost(data)) return <View style={[s.card, { backgroundColor: c.card }]}><T muted>This post isn’t available.</T></View>;
  return <Card post={data} context={context} focal={focal} />;
});

function Card({ post, context, focal }: { post: PostDTO; context?: EntryContext; focal?: boolean }) {
  const { c } = useTheme();
  const router = useRouter();
  const toggle = useToggle(post);
  const open = () => router.push({ pathname: "/post/[id]", params: { id: post.id } });
  const profile = (handle: string) => router.push({ pathname: "/user/[handle]", params: { handle } });
  const v = post.viewer;
  return (
    <Pressable onPress={focal ? undefined : open} style={[s.card, { backgroundColor: c.card }]}>
      {context?.type === "repost" ? <T muted size={13} style={{ marginBottom: 8 }}>{context.by.displayName} shared</T> : null}
      <View style={s.row}>
        <Pressable accessibilityRole="link" accessibilityLabel={`${post.author.displayName}, @${post.author.handle}`} onPress={() => profile(post.author.handle)} style={[s.row, { flex: 1 }]}>
          <Avatar user={post.author} />
          <View style={{ flex: 1 }}>
            <View style={[s.row, { gap: 4 }]}><T bold numberOfLines={1} style={{ flexShrink: 1 }}>{post.author.displayName}</T>{post.author.institution ? <VerifiedMark /> : null}</View>
            <T muted size={13} numberOfLines={1}>@{post.author.handle} · {relativeTime(post.createdAt)}</T>
          </View>
        </Pressable>
        <PostMenu post={post} />
      </View>
      {post.replyingTo.length ? <T muted size={13} style={{ marginTop: 8 }}>Replying to {post.replyingTo.map((h) => `@${h}`).join(" ")}</T> : null}
      {post.text ? <RichText text={post.text} size={focal ? 19 : 15} onMention={profile} /> : null}
      <Media post={post} />
      <Poll post={post} />
      {post.quoted ? (
        <Pressable disabled={!isPost(post.quoted)} onPress={() => router.push({ pathname: "/post/[id]", params: { id: post.quoted!.id } })} style={[s.quote, { borderColor: c.line }]}>
          {isPost(post.quoted) ? <><T bold size={14}>{post.quoted.author.displayName}</T><T size={14} numberOfLines={5}>{post.quoted.text}</T></> : <T muted size={14}>This post isn’t available.</T>}
        </Pressable>
      ) : null}
      <View style={[s.row, { marginTop: 10, justifyContent: "space-between" }]}>
        <Action icon="chatbubble-outline" label="Reply" count={post.counts.replies} disabled={!v.canReply} onPress={() => router.push({ pathname: "/compose", params: { replyTo: post.id, handle: post.author.handle } })} />
        <Action icon="repeat-outline" label="Share" count={post.counts.reposts} on={v.reposted} color={c.share} disabled={post.author.isProtected && !v.reposted} onPress={() => toggle.mutate({ kind: "repost", on: !v.reposted })} />
        <Action icon={v.liked ? "heart" : "heart-outline"} label="Cheer" count={post.counts.likes} on={v.liked} color={c.cheer} onPress={() => toggle.mutate({ kind: "like", on: !v.liked })} />
        <Action icon={v.bookmarked ? "bookmark" : "bookmark-outline"} label="Save" on={v.bookmarked} color={c.link} onPress={() => toggle.mutate({ kind: "bookmark", on: !v.bookmarked })} />
      </View>
    </Pressable>
  );
}

function Action({ icon, label, count, on, color, disabled, onPress }: { icon: ComponentProps<typeof Ionicons>["name"]; label: string; count?: number; on?: boolean; color?: string; disabled?: boolean; onPress: () => void }) {
  const { c } = useTheme();
  const tint = on && color ? color : c.muted;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={count ? `${label}, ${count}` : label} aria-selected={on} aria-disabled={disabled} disabled={disabled} hitSlop={8} onPress={onPress} style={[s.row, { gap: 5, minHeight: 32, opacity: disabled ? 0.4 : 1 }]}>
      <Ionicons name={icon} size={19} color={tint} />
      {count ? <T size={13} color={tint}>{compactCount(count)}</T> : null}
    </Pressable>
  );
}

function RichText({ text, size, onMention }: { text: string; size: number; onMention: (handle: string) => void }) {
  const { c } = useTheme();
  return (
    <T size={size} style={{ marginTop: 10 }}>
      {extractEntities(text).map((e, i) =>
        e.type === "mention" ? <T key={i} size={size} color={c.link} onPress={() => onMention(e.handle)}>{e.text}</T>
        : e.type === "url" ? <T key={i} size={size} color={c.link} accessibilityRole="link" onPress={() => void WebBrowser.openBrowserAsync(e.href)}>{e.display}</T>
        : e.text,
      )}
    </T>
  );
}

function Media({ post }: { post: PostDTO }) {
  const { c } = useTheme();
  const [shown, setShown] = useState(!post.sensitive);
  if (!post.media.length) return null;
  if (!shown) return <Pressable accessibilityRole="button" onPress={() => setShown(true)} style={[s.hidden, { backgroundColor: c.subtle }]}><T bold>Sensitive content</T><T muted size={13}>Tap to show</T></Pressable>;
  const one = post.media.length === 1 ? post.media[0] : null;
  return (
    <View style={s.media}>
      {post.media.map((m) => {
        const picture = <Image source={media(m.kind === "VIDEO" ? m.thumbUrl : m.url)} alt={m.alt || "Photo"} contentFit="cover" transition={150} style={{ width: "100%", height: "100%", borderRadius: 14, backgroundColor: c.subtle }} />;
        const box = { width: one ? ("100%" as const) : ("49%" as const), aspectRatio: one?.width && one.height ? Math.min(2, Math.max(0.75, one.width / one.height)) : 1 };
        if (m.kind !== "VIDEO") return <View key={m.id} style={box}>{picture}</View>;
        // Videos play on the website for now.
        return (
          <Pressable key={m.id} accessibilityRole="button" accessibilityLabel="Play video" onPress={() => void WebBrowser.openBrowserAsync(`${API_URL}/${post.author.handle}/status/${post.id}`)} style={box}>
            {picture}
            <View style={s.play}><Ionicons name="play" size={26} color="#fff" /></View>
          </Pressable>
        );
      })}
    </View>
  );
}

function Poll({ post }: { post: PostDTO }) {
  const { c } = useTheme();
  const qc = useQueryClient();
  const vote = useMutation({ mutationFn: (optionId: string) => api<PostDTO>("POST", `/posts/${post.id}/vote`, { optionId }), onSuccess: (p) => qc.setQueryData(["post", post.id], p) });
  const poll = post.poll;
  if (!poll) return null;
  return (
    <View style={{ marginTop: 10, gap: 6 }}>
      {poll.options.map((o) => {
        const share = poll.totalVotes ? Math.round((o.votes / poll.totalVotes) * 100) : 0;
        return (
          <Pressable key={o.id} accessibilityRole="button" disabled={!poll.canVote || vote.isPending} onPress={() => vote.mutate(o.id)} style={[s.option, { borderColor: c.line }]}>
            {poll.canVote ? null : <View style={[s.bar, { width: `${share}%`, backgroundColor: c.subtle }]} />}
            <T bold={poll.viewerVoteOptionId === o.id} style={{ flex: 1 }}>{o.label}</T>
            {poll.canVote ? null : <T muted>{share}%</T>}
          </Pressable>
        );
      })}
      <T muted size={13}>{vote.isError ? errorMessage(vote.error) : `${poll.totalVotes} vote${poll.totalVotes === 1 ? "" : "s"}${poll.closed ? " · Final results" : ""}`}</T>
    </View>
  );
}

function PostMenu({ post }: { post: PostDTO }) {
  const { c } = useTheme();
  const qc = useQueryClient();
  const [sheet, setSheet] = useState<"menu" | "report" | "delete" | "block" | null>(null);
  const [note, setNote] = useState("");
  const act = useMutation({ mutationFn: (fn: () => Promise<unknown>) => fn(), onError: (e) => setNote(errorMessage(e)) });
  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: ["timeline"] }), qc.invalidateQueries({ queryKey: ["post", post.id] }), qc.invalidateQueries({ queryKey: ["detail"] })]);
  const run = (fn: () => Promise<unknown>, done: string) => act.mutate(async () => { await fn(); setNote(done); await refresh(); });
  const later = (next: typeof sheet) => () => setTimeout(() => setSheet(next), 50);
  return (
    <>
      {note ? <T muted size={12} accessibilityLiveRegion="polite">{note}</T> : null}
      <Pressable accessibilityRole="button" accessibilityLabel="More" hitSlop={10} onPress={() => setSheet("menu")}><Ionicons name="ellipsis-horizontal" size={19} color={c.muted} /></Pressable>
      {sheet === "menu" && <Sheet onClose={() => setSheet(null)} choices={post.viewer.isAuthor ? [{ label: "Delete post", danger: true, onPress: later("delete") }] : [{ label: "Report post", onPress: later("report") }, { label: `Block @${post.author.handle}`, danger: true, onPress: later("block") }]} />}
      {sheet === "delete" && <Sheet title="Delete this post?" onClose={() => setSheet(null)} choices={[{ label: "Delete", danger: true, onPress: () => run(() => api("DELETE", `/posts/${post.id}`), "Deleted") }]} />}
      {sheet === "block" && <Sheet title={`Block @${post.author.handle}? You won’t see each other’s posts.`} onClose={() => setSheet(null)} choices={[{ label: "Block", danger: true, onPress: () => run(() => api("PUT", `/users/${post.author.handle}/block`), "Blocked") }]} />}
      {sheet === "report" && <Sheet title="What’s wrong with this post?" onClose={() => setSheet(null)} choices={REASONS.map(([category, label]) => ({ label, onPress: () => run(() => api("POST", "/reports", { targetType: "POST", targetId: post.id, category }), "Reported") }))} />}
    </>
  );
}

const s = StyleSheet.create({
  card: { padding: 14, marginHorizontal: 12, marginTop: 10, borderRadius: 18 },
  row: { flexDirection: "row", alignItems: "center", gap: 10 },
  quote: { marginTop: 10, borderWidth: 1, borderRadius: 14, padding: 12, gap: 3 },
  media: { marginTop: 10, flexDirection: "row", flexWrap: "wrap", gap: 6 },
  hidden: { marginTop: 10, borderRadius: 14, padding: 28, alignItems: "center" },
  play: { position: "absolute", top: "50%", left: "50%", margin: -28, width: 56, height: 56, borderRadius: 28, backgroundColor: "rgba(0,0,0,0.55)", alignItems: "center", justifyContent: "center" },
  option: { minHeight: 40, borderWidth: 1, borderRadius: 11, paddingHorizontal: 12, flexDirection: "row", alignItems: "center", overflow: "hidden" },
  bar: { position: "absolute", left: 0, top: 0, bottom: 0 },
});
