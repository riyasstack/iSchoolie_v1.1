import { SessionGate } from "@/components/providers";

/** Institution workspaces have their own shell, outside the social network's. */
export default function InstitutionLayout({ children }: { children: React.ReactNode }) {
  return <SessionGate>{children}</SessionGate>;
}
