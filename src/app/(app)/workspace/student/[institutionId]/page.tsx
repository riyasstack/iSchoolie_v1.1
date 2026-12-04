import type { Metadata } from "next";
import { StudentWorkspaceView } from "@/features/institutions/mine";

export const metadata: Metadata = { title: "Student workspace" };

export default async function Page({ params }: { params: Promise<{ institutionId: string }> }) {
  const { institutionId } = await params;
  return <StudentWorkspaceView institutionId={institutionId} />;
}
