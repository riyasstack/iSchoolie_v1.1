import type { Metadata } from "next";
import { InstitutionView } from "@/features/institutions/directory";

export const metadata: Metadata = { title: "Institution" };

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <InstitutionView slug={slug} />;
}
