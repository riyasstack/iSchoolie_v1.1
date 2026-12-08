import type { Metadata } from "next";
import { RegisterView } from "@/features/institutions/directory";

export const metadata: Metadata = { title: "Register your institution" };

export default async function Page({ searchParams }: { searchParams: Promise<{ claim?: string }> }) {
  const { claim } = await searchParams;
  return <RegisterView claim={/^[a-z0-9-]+$/.test(claim ?? "") ? claim : undefined} />;
}
