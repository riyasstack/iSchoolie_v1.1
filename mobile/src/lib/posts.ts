/** Every post is cached once, so a cheer or a vote shows on every screen. */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { PostDTO, TimelinePage, UnavailableDTO } from "@shared/types";
import { api, get } from "./api";

export const isPost = (p: PostDTO | UnavailableDTO | null | undefined): p is PostDTO => !!p && "author" in p;
export function seed(qc: QueryClient, posts: (PostDTO | UnavailableDTO | null)[]) {
  for (const p of posts) if (isPost(p)) qc.setQueryData(["post", p.id], p);
}

export function useTimeline(path: string, enabled = true) {
  const qc = useQueryClient();
  return useInfiniteQuery({
    queryKey: ["timeline", path],
    enabled,
    initialPageParam: "",
    queryFn: async ({ pageParam, signal }) => {
      const page = await get<TimelinePage>(`${path}${pageParam ? `${path.includes("?") ? "&" : "?"}cursor=${encodeURIComponent(pageParam)}` : ""}`, signal);
      seed(qc, page.posts);
      return page;
    },
    getNextPageParam: (l) => l.nextCursor,
  });
}

export const usePost = (id: string) => useQuery({ queryKey: ["post", id], queryFn: ({ signal }) => get<PostDTO | UnavailableDTO>(`/posts/${id}`, signal), staleTime: 60_000 });

export type Toggle = "like" | "repost" | "bookmark";
const FIELD = { like: "liked", repost: "reposted", bookmark: "bookmarked" } as const;

/** Changes show at once and go back if saving fails. */
export function useToggle(post: PostDTO) {
  const qc = useQueryClient();
  const key = ["post", post.id];
  return useMutation({
    mutationFn: ({ kind, on }: { kind: Toggle; on: boolean }) => api<PostDTO>(on ? "PUT" : "DELETE", `/posts/${post.id}/${kind}`),
    onMutate: async ({ kind, on }) => {
      await qc.cancelQueries({ queryKey: key });
      const before = qc.getQueryData<PostDTO>(key) ?? post;
      const count = kind === "like" ? "likes" : kind === "repost" ? "reposts" : null;
      qc.setQueryData<PostDTO>(key, { ...before, viewer: { ...before.viewer, [FIELD[kind]]: on }, counts: count ? { ...before.counts, [count]: Math.max(0, before.counts[count] + (on ? 1 : -1)) } : before.counts });
      return before;
    },
    onSuccess: (saved) => qc.setQueryData(key, saved),
    onError: (_e, _v, before) => qc.setQueryData(key, before),
  });
}
