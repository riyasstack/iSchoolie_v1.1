import type { Metadata } from "next";
import { GuardianWorkspaceView } from "@/features/institutions/mine";

export const metadata: Metadata = { title: "Guardian workspace" };

export default async function Page({ params }: { params: Promise<{ linkId: string }> }) {
  const { linkId } = await params;
  return <GuardianWorkspaceView key={linkId} linkId={linkId} />;
}
