import type { Metadata } from "next";
import { InstitutionWorkspace } from "@/features/institutions/workspace";

export const metadata: Metadata = { title: "Institution workspace" };

export default async function Page({ params }: { params: Promise<{ institutionId: string; section?: string[] }> }) {
  const { institutionId, section } = await params;
  return <InstitutionWorkspace key={institutionId} institutionId={institutionId} section={section ?? []} />;
}
