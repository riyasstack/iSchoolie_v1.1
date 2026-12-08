import type { Metadata } from "next";
import { ApplicationView } from "@/features/institutions/application";

export const metadata: Metadata = { title: "Institution application" };

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <ApplicationView id={id} />;
}
