import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Image } from "expo-image";
import { StyleSheet, View } from "react-native";
import { compactCount } from "@shared/format";
import type { ProfileDTO } from "@shared/types";
import { api, errorMessage, get, media } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useTheme } from "@/lib/theme";
import { Timeline } from "./timeline";
import { Avatar, Button, Loading, Message, T, VerifiedMark } from "./ui";

export function Profile({ handle }: { handle: string }) {
  const { c } = useTheme();
  const { signOut } = useSession();
  const qc = useQueryClient();
  const key = ["profile", handle.toLowerCase()];
  const q = useQuery({ queryKey: key, queryFn: ({ signal }) => get<ProfileDTO>(`/users/${handle}`, signal) });
  const follow = useMutation({
    mutationFn: (on: boolean) => api(on ? "PUT" : "DELETE", `/users/${handle}/follow`),
    onSuccess: () => Promise.all([qc.invalidateQueries({ queryKey: key }), qc.invalidateQueries({ queryKey: ["timeline"] })]),
  });
  if (q.isPending) return <Loading />;
  if (q.isError) return <Message title="Couldn’t load this profile" body={errorMessage(q.error)} action={<Button label="Try again" onPress={() => void q.refetch()} />} />;
  const p = q.data;
  const r = p.relationship;
  const following = r.following || r.requested;
  const header = (
    <View style={[s.card, { backgroundColor: c.card }]}>
      {p.bannerUrl ? <Image source={media(p.bannerUrl)} style={s.banner} contentFit="cover" alt="" /> : <View style={{ height: 16 }} />}
      <View style={{ paddingHorizontal: 16, paddingBottom: 16, gap: 6, marginTop: p.bannerUrl ? -32 : 0 }}>
        <View style={s.top}>
          <View style={{ borderRadius: 40, borderWidth: 3, borderColor: c.card }}><Avatar user={p} size={70} /></View>
          {p.isSelf ? <Button kind="plain" label="Log out" onPress={() => void signOut()} style={s.small} /> : r.blocking || r.blockedBy || p.suspended ? null : <Button kind={following ? "plain" : "primary"} label={r.requested ? "Requested" : r.following ? "Following" : "Follow"} disabled={follow.isPending} onPress={() => follow.mutate(!following)} style={s.small} />}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}><T bold size={21}>{p.displayName}</T>{p.institution ? <VerifiedMark /> : null}</View>
        <T muted>@{p.handle}</T>
        {p.bio ? <T>{p.bio}</T> : null}
        <T muted><T bold>{compactCount(p.followingCount)}</T> following   <T bold>{compactCount(p.followersCount)}</T> followers</T>
        {follow.isError ? <T color={c.danger}>{errorMessage(follow.error)}</T> : null}
      </View>
    </View>
  );
  return <Timeline path={`/users/${handle}/timeline?tab=posts`} header={p.canViewContent ? header : <>{header}<Message title="These posts are protected" body="Only approved followers can see them." /></>} enabled={p.canViewContent} empty="No posts yet" />;
}

const s = StyleSheet.create({
  card: { margin: 12, marginBottom: 0, borderRadius: 18, overflow: "hidden" },
  banner: { width: "100%", height: 120 },
  small: { minHeight: 38 },
  top: { flexDirection: "row", alignItems: "flex-end", justifyContent: "space-between" },
});
