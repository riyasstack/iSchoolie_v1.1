import { Redirect } from "expo-router";

/**
 * The sign-in link returns here (phones through ischoolie://auth, browsers through /auth). The
 * code is swapped for a session token by lib/session.tsx, so this screen only moves on.
 */
export default function Auth() {
  return <Redirect href="/" />;
}
