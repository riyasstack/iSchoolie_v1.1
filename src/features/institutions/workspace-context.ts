"use client";
import { createContext, useContext } from "react";
import type { Permission } from "@/lib/institutions";
import type { WorkspaceInfo } from "@/server/institutions/members";
import type { Json } from "./kit";

export type Info = Json<WorkspaceInfo>;
export const InstitutionContext = createContext<Info | null>(null);

export function useInstitution() {
  const i = useContext(InstitutionContext);
  if (!i) throw new Error("useInstitution outside an institution workspace");
  return { ...i, api: `/workspace/institutions/${i.id}`, href: `/workspace/institution/${i.id}`, can: (p: Permission) => i.permissions.includes(p), writable: i.status === "VERIFIED" };
}
