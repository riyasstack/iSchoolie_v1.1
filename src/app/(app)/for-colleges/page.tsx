import type { Metadata } from "next";
import { ForView } from "@/features/institutions/directory";

export const metadata: Metadata = { title: "For colleges and universities" };

export default function Page() {
  return <ForView kind="colleges" />;
}
