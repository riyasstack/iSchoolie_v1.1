import type { Metadata } from "next";
import { VerificationInfo } from "@/features/institutions/directory";

export const metadata: Metadata = { title: "Institution verification" };

export default function Page() {
  return <VerificationInfo />;
}
