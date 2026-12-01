/**
 * Signs out (live mode). The server clears the session cookie and answers with where to go:
 * WorkOS's logout URL — which ends the WorkOS session as well, then returns to the app — or
 * /home when there was no session.
 */
export async function signOut() {
  let to = "/home";
  try {
    const res = await fetch("/auth/signout", { method: "POST", credentials: "same-origin" });
    const body = (await res.json().catch(() => null)) as { data?: { redirect?: unknown } } | null;
    if (res.ok && typeof body?.data?.redirect === "string") to = body.data.redirect;
  } finally {
    window.location.assign(to);
  }
}
