import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocalSearchParams } from "expo-router";
import { FlatList } from "react-native";
import type { PostDetailDTO } from "@shared/types";
import { PostCard } from "@/components/post-card";
import { Button, Loading, Message } from "@/components/ui";
import { errorMessage, get } from "@/lib/api";
import { seed } from "@/lib/posts";
import { useTheme } from "@/lib/theme";

export default function Post() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { c } = useTheme();
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["detail", id],
    queryFn: async ({ signal }) => {
      const d = await get<PostDetailDTO>(`/posts/${id}/detail`, signal);
      seed(qc, [d.focal, ...d.ancestors, ...d.replies, ...d.posts]);
      return d;
    },
  });
  if (q.isPending) return <Loading />;
  if (q.isError) return <Message title="Couldn’t load this post" body={errorMessage(q.error)} action={<Button label="Try again" onPress={() => void q.refetch()} />} />;
  const ids = [...q.data.ancestors, q.data.focal, ...q.data.replies].map((p) => p.id);
  return <FlatList data={ids} keyExtractor={(x) => x} renderItem={({ item }) => <PostCard id={item} focal={item === id} />} style={{ backgroundColor: c.canvas }} contentContainerStyle={{ paddingBottom: 32, width: "100%", maxWidth: 640, alignSelf: "center" }} refreshing={q.isRefetching} onRefresh={() => void q.refetch()} />;
}
