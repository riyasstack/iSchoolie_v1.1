import type { Metadata } from "next";
import { Suspense } from "react";
import { OnboardingForm } from "@/features/auth/auth-forms";
import { authEnv } from "../auth-env";

export const metadata: Metadata = { title: "Pick a username" };

export default function Page() {
  return (
    <Suspense>
      <OnboardingForm env={authEnv()} />
    </Suspense>
  );
}
