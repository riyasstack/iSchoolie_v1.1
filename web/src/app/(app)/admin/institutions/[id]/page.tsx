import type { Metadata } from "next";
import { ReviewView } from "@/features/institutions/application";

export const metadata: Metadata = { title: "Review application" };

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <ReviewView id={id} />;
}
