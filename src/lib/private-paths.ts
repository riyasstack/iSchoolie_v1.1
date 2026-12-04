/** Pages that only make sense with an account (everything else is browsable by guests in live mode). */
const PRIVATE_PREFIXES = [
  "/messages", "/notifications", "/i/bookmarks", "/settings", "/compose", "/i/follower_requests",
  "/workspace", "/admin", "/institutions/register", "/institutions/applications",
  "/i/lists/create", "/i/moments/create", "/i/connect", "/onboarding",
];
const PRIVATE_PATTERNS = [/^\/i\/(lists|moments)\/[^/]+\/edit\/?$/];

function matchesPrefix(path: string, prefixes: string[]) {
  return prefixes.some((p) => path === p || path.startsWith(p + "/"));
}

export function isPrivatePath(path: string): boolean {
  return matchesPrefix(path, PRIVATE_PREFIXES) || PRIVATE_PATTERNS.some((re) => re.test(path));
}
