import type { Metadata } from "next";
import { DirectoryView } from "@/features/institutions/directory";

export const metadata: Metadata = { title: "Institutions" };

export default function Page() {
  return <DirectoryView />;
}
