import type { Metadata } from "next";
import { ForView } from "@/features/institutions/directory";

export const metadata: Metadata = { title: "For schools" };

export default function Page() {
  return <ForView kind="schools" />;
}
