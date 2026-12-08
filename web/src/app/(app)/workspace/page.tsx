import type { Metadata } from "next";
import { MyWorkspacesView } from "@/features/institutions/mine";

export const metadata: Metadata = { title: "My workspaces" };

export default function Page() {
  return <MyWorkspacesView />;
}
