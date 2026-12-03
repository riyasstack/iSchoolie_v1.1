"use client";
/**
 * On/off controls that change the moment they're pressed and save in the background.
 *
 * Saves with the same `id` run one after another, so quick taps reach the server in order, and
 * only the last reply is applied (an earlier one would make the control jump back). If the last
 * save fails, the change is undone, the data is fetched again and the person is told.
 */
import { useMutation, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { useToast } from "@/components/ui/toast";
import { errorMessage } from "@/lib/api";

export function useInstant<V, R>(o: {
  id: string;
  /** Cached data the change touches: in-flight fetches of it are dropped, and it's refetched after a failure. */
  data: QueryKey[];
  /** Shows the change; returns how to undo it. */
  show: (v: V) => () => void;
  save: (v: V) => Promise<R>;
  saved?: (r: R, v: V) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const mutationKey = ["instant", o.id];
  const isLast = () => qc.isMutating({ mutationKey }) <= 1;
  return useMutation({
    mutationKey,
    scope: { id: o.id },
    mutationFn: o.save,
    onMutate: async (v: V) => {
      await Promise.all(o.data.map((queryKey) => qc.cancelQueries({ queryKey })));
      return { undo: o.show(v) };
    },
    onSuccess: (r, v) => {
      if (isLast()) o.saved?.(r, v);
    },
    onError: (e, _v, c) => {
      if (isLast()) {
        c?.undo();
        for (const queryKey of o.data) void qc.invalidateQueries({ queryKey });
      }
      toast({ text: errorMessage(e), tone: "error" });
    },
  });
}
