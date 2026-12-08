/**
 * Live-mode identity (APP_MODE=live): WorkOS AuthKit (./workos.ts) verifies who the person is;
 * this module maps a signed-in WorkOS user to an iSchoolie profile in the single LIVE
 * workspace — the shared network.
 *
 * Viewers:
 *  - member:     signed in and onboarded (has a profile)
 *  - onboarding: signed in but hasn't picked a username yet
 *  - guest:      not signed in — read-only browsing of public content
 *
 * Guests and onboarding viewers never write: the API router refuses every mutation and
 * every private read for them (see `guest` flags in api-routes.ts).
 *
 * Profile ↔ account link: AuthIdentity(provider "workos", subject = WorkOS user id). Profiles
 * from the Supabase era are still linked as ("supabase", Supabase user id). The migration tool
 * (scripts/migrate-from-supabase.ts import-auth) creates their WorkOS users with
 * external_id = that Supabase id; at the owner's first sign-in the link is relabelled to the
 * WorkOS user, so the live site keeps working until the new version is deployed.
 */
import { prisma } from "../database/db";
import { AppError, invalid } from "../api/errors";
import { rateLimit } from "../api/ratelimit";
import type { RequestContext } from "./context";
import { graphemeLength, validateHandle, NAME_MAX } from "@/shared/text";

export const GUEST_ACTOR_ID = "guest";
/** AuthIdentity.provider for every link. */
export const AUTH_PROVIDER = "workos";
/** Links from the Supabase era, claimed at the owner's first WorkOS sign-in. */
export const LEGACY_PROVIDER = "supabase";

/** The verified, signed-in account behind a request (WorkOS user, from the session). */
export interface SignedInAccount {
  id: string;
  email: string;
  /** WorkOS has confirmed the address (email code, or a Google/GitHub sign-in). */
  emailVerified: boolean;
  name: string;
  /**
   * WorkOS external_id: the Supabase user id this account was imported from. Only the import
   * tool can set it (WorkOS API with the secret key), never the person signing in.
   */
  externalId?: string | null;
}

const identityUser = { user: { select: { id: true, handle: true, suspended: true, workspaceId: true } } } as const;

/**
 * The profile link of a signed-in account. An account imported from Supabase claims the
 * profile linked to its Supabase id the first time it signs in (relabelled in place, once).
 */
async function identityFor(account: SignedInAccount, workspaceId: string) {
  const mine = await prisma.authIdentity.findUnique({ where: { provider_subject: { provider: AUTH_PROVIDER, subject: account.id } }, include: identityUser });
  if (mine) return mine;
  // 1. Imported from Supabase: WorkOS external_id = the Supabase user id.
  let legacy = account.externalId
    ? await prisma.authIdentity.findUnique({ where: { provider_subject: { provider: LEGACY_PROVIDER, subject: account.externalId } }, include: identityUser })
    : null;
  // 2. Not imported: the Supabase-era profile with the same email, once WorkOS has verified that
  //    the person controls the inbox (as a password reset by email would). Ambiguous matches are left alone.
  if (!legacy && account.emailVerified && account.email) {
    const matches = await prisma.authIdentity.findMany({
      where: { provider: LEGACY_PROVIDER, email: { equals: account.email, mode: "insensitive" } },
      include: identityUser,
      take: 2,
    });
    if (matches.length === 1) legacy = matches[0];
  }
  if (!legacy || legacy.user.workspaceId !== workspaceId) return null;
  try {
    return await prisma.authIdentity.update({
      where: { id: legacy.id, provider: LEGACY_PROVIDER },
      data: { provider: AUTH_PROVIDER, subject: account.id, email: account.email },
      include: identityUser,
    });
  } catch {
    // A parallel request claimed it first.
    return prisma.authIdentity.findUnique({ where: { provider_subject: { provider: AUTH_PROVIDER, subject: account.id } }, include: identityUser });
  }
}

let cachedLive: { id: string; createdAt: Date } | null = null;

/** The single LIVE workspace (created on first use). */
export async function liveWorkspace(): Promise<{ id: string; createdAt: Date }> {
  if (cachedLive) return cachedLive;
  const existing = await prisma.demoWorkspace.findFirst({ where: { kind: "LIVE" }, orderBy: { createdAt: "asc" }, select: { id: true, createdAt: true } });
  cachedLive = existing ?? (await prisma.demoWorkspace.create({ data: { kind: "LIVE", seedVersion: 0, expiresAt: null }, select: { id: true, createdAt: true } }));
  return cachedLive;
}

function base(ws: { id: string; createdAt: Date }) {
  return {
    mode: "live" as const,
    workspace: { id: ws.id, kind: "LIVE" as const, createdAt: ws.createdAt, expiresAt: null },
    capabilities: { switchActor: false, resetWorkspace: false },
  };
}

export async function contextFromAccount(account: SignedInAccount | null): Promise<RequestContext> {
  const ws = await liveWorkspace();
  if (!account) return { ...base(ws), viewer: "guest", actor: { id: GUEST_ACTOR_ID, handle: "" } };
  const identity = await identityFor(account, ws.id);
  const auth = { subject: account.id, email: account.email, emailVerified: account.emailVerified };
  if (!identity || identity.user.workspaceId !== ws.id) {
    return { ...base(ws), viewer: "onboarding", actor: { id: GUEST_ACTOR_ID, handle: "" }, auth: { ...auth, suggestion: suggestionsFor(account) } };
  }
  if (identity.user.suspended) throw new AppError("FORBIDDEN", "This account is suspended.");
  return { ...base(ws), viewer: "member", actor: { id: identity.user.id, handle: identity.user.handle }, auth };
}

/** Suggested display name and handle from the account (sign-up name or provider profile). */
export function suggestionsFor(account: { name?: string | null; email?: string | null }) {
  const local = account.email?.split("@")[0] ?? "";
  const name = (account.name?.trim() || local).trim().slice(0, NAME_MAX);
  const raw = (local || name).toLowerCase();
  const handle = raw.replace(/[^a-z0-9_]/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "").slice(0, 15);
  return { displayName: name, handle: handle.length >= 4 ? handle : "" };
}

/** Creates the member profile for a signed-in account (once). */
export async function createMemberProfile(account: SignedInAccount, input: { handle: string; displayName: string }) {
  const ws = await liveWorkspace();
  await rateLimit(`onboard:${account.id}`, 20, 3600);
  // WorkOS normally won't finish a sign-in before the address is confirmed; enforce it here too.
  if (!account.emailVerified) throw new AppError("FORBIDDEN", "Confirm your email address first: log out, log in again and enter the code we email you.");
  const handle = input.handle.trim();
  const err = validateHandle(handle);
  if (err) throw invalid(err);
  const displayName = input.displayName.replace(/\s+/g, " ").trim();
  if (graphemeLength(displayName) < 1 || graphemeLength(displayName) > NAME_MAX) throw invalid(`Name must be 1–${NAME_MAX} characters.`);
  const existing = await prisma.authIdentity.findUnique({ where: { provider_subject: { provider: AUTH_PROVIDER, subject: account.id } } });
  if (existing) throw new AppError("CONFLICT", "This account already has a profile.");
  const taken = await prisma.user.findUnique({ where: { workspaceId_handleLower: { workspaceId: ws.id, handleLower: handle.toLowerCase() } } });
  if (taken) throw new AppError("CONFLICT", "That username has been taken. Please choose another.");
  try {
    return await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: { workspaceId: ws.id, handle, handleLower: handle.toLowerCase(), displayName, isSeedActor: false },
      });
      await tx.preferences.create({ data: { userId: user.id, workspaceId: ws.id } });
      await tx.authIdentity.create({ data: { provider: AUTH_PROVIDER, subject: account.id, userId: user.id, email: account.email } });
      return { handle: user.handle };
    });
  } catch (e) {
    if ((e as { code?: string }).code === "P2002") throw new AppError("CONFLICT", "That username has been taken. Please choose another.");
    throw e;
  }
}

/** Server-side check that a handle is available (onboarding form). */
export async function handleAvailable(handle: string) {
  const err = validateHandle(handle);
  if (err) return { available: false, reason: err };
  const ws = await liveWorkspace();
  const taken = await prisma.user.findUnique({ where: { workspaceId_handleLower: { workspaceId: ws.id, handleLower: handle.toLowerCase() } } });
  return taken ? { available: false, reason: "That username has been taken." } : { available: true, reason: null };
}
