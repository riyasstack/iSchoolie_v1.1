import type { Metadata } from "next";
import { PlatformView } from "@/features/institutions/application";

export const metadata: Metadata = { title: "Institution verification" };

export default async function Page({ searchParams }: { searchParams: Promise<{ queue?: string }> }) {
  const { queue } = await searchParams;
  return <PlatformView tab={queue ?? "pending"} />;
}
