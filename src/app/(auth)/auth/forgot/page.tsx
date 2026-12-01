import { redirect } from "next/navigation";

/** Password resets happen on WorkOS AuthKit ("Forgot password?" on its sign-in page). */
export default function Page() {
  redirect("/signin");
}
