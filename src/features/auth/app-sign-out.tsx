"use client";
import { signOut } from "@/lib/sign-out";

export function AppSignOut() {
  return (
    <button type="button" onClick={signOut} className="min-h-[44px] text-sm text-fg2 hover:underline">
      Not you? Log out here, then try again from the app
    </button>
  );
}
