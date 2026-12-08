/** Cookies left behind by the old Supabase Auth integration (sb-<ref>-auth-token[.n], …-code-verifier). */
export const LEGACY_SUPABASE_COOKIE = /^sb-[a-z0-9]+-auth-token(-code-verifier)?(\.\d+)?$/;
