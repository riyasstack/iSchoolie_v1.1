import type { ReactElement } from "react";
import { FlatList, RefreshControl } from "react-native";
import { errorMessage } from "@/lib/api";
import { useTimeline } from "@/lib/posts";
import { useTheme } from "@/lib/theme";
import { PostCard } from "./post-card";
import { Button, Loading, Message } from "./ui";

export function Timeline({ path, header, empty, enabled }: { path: string; header?: ReactElement; empty: string; enabled?: boolean }) {
  const { c } = useTheme();
  const q = useTimeline(path, enabled);
  // Pages can overlap when new posts arrive between loads.
  const items = [...new Map((q.data?.pages ?? []).flatMap((p) => p.entries).map((e) => [e.key, e])).values()];
  return (
    <FlatList
      data={items}
      keyExtractor={(e) => e.key}
      renderItem={({ item }) => <PostCard id={item.postId} context={item.context} />}
      ListHeaderComponent={header}
      ListEmptyComponent={enabled === false ? undefined : q.isPending ? <Loading /> : q.isError ? <Message title="Couldn’t load posts" body={errorMessage(q.error)} action={<Button label="Try again" onPress={() => void q.refetch()} />} /> : <Message title={empty} />}
      ListFooterComponent={q.isFetchingNextPage ? <Loading /> : undefined}
      onEndReached={() => q.hasNextPage && !q.isFetchingNextPage && void q.fetchNextPage()}
      onEndReachedThreshold={1}
      refreshControl={<RefreshControl refreshing={q.isRefetching && !q.isFetchingNextPage} onRefresh={() => void q.refetch()} tintColor={c.muted} />}
      style={{ backgroundColor: c.canvas }}
      contentContainerStyle={{ paddingBottom: 96, width: "100%", maxWidth: 640, alignSelf: "center" }}
    />
  );
}
