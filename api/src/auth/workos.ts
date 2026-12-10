/**
 * WorkOS AuthKit proves who someone is, and nothing more: memberships and roles live only in our
 * database. This is the only place that talks to WorkOS; tests use a fake with the same shape.
 */
import { WorkOS } from "@workos-inc/node";

export interface WorkosAccount {
  /** The WorkOS user id (AuthIdentity.subject). */
  id: string;
  email: string;
  emailVerified: boolean;
  name: string;
  /** The WorkOS session, so a WorkOS sign-out or password reset can end ours too. */
  sessionId: string | null;
}

export interface WorkosPort {
  /** Where to send the browser to sign in (AuthKit's hosted pages), with PKCE. */
  authorizationUrl(input: { state: string; codeChallenge: string; screenHint?: "sign-up" | "sign-in"; maxAgeSeconds?: number; loginHint?: string }): string;
  /** Swaps the code WorkOS sent back for the verified account. */
  authenticate(code: string, codeVerifier: string): Promise<WorkosAccount>;
  /** Whether WorkOS ended this session (sign-out elsewhere, password reset, suspension). */
  sessionRevoked(userId: string, sessionId: string): Promise<boolean>;
  /** WorkOS's sign-out page for a session, returning to our web app. */
  logoutUrl(sessionId: string, returnTo: string): string;
  /** A one-time link to WorkOS's page for setting a new password, for this account's email. */
  passwordResetUrl(email: string): Promise<string>;
}

export const WORKOS = Symbol("WORKOS");

/** The WorkOS session id is the "sid" claim of the access token WorkOS just issued to us. */
function sessionIdOf(accessToken: string): string | null {
  try {
    const payload = JSON.parse(Buffer.from(accessToken.split(".")[1] ?? "", "base64url").toString("utf8")) as { sid?: unknown };
    return typeof payload.sid === "string" ? payload.sid : null;
  } catch {
    return null;
  }
}

export class WorkosClient implements WorkosPort {
  private readonly workos: WorkOS;

  constructor(private readonly config: { clientId: string; apiKey: string; redirectUri: string }) {
    this.workos = new WorkOS(config.apiKey, { clientId: config.clientId });
  }

  authorizationUrl(input: { state: string; codeChallenge: string; screenHint?: "sign-up" | "sign-in"; maxAgeSeconds?: number; loginHint?: string }) {
    return this.workos.userManagement.getAuthorizationUrl({
      provider: "authkit",
      clientId: this.config.clientId,
      redirectUri: this.config.redirectUri,
      state: input.state,
      codeChallenge: input.codeChallenge,
      codeChallengeMethod: "S256",
      ...(input.screenHint ? { screenHint: input.screenHint } : {}),
      // Forces a fresh sign-in when the last one is older than this (password changes).
      ...(input.maxAgeSeconds ? { maxAge: input.maxAgeSeconds } : {}),
      ...(input.loginHint ? { loginHint: input.loginHint } : {}),
    });
  }

  async authenticate(code: string, codeVerifier: string): Promise<WorkosAccount> {
    const r = await this.workos.userManagement.authenticateWithCode({ clientId: this.config.clientId, code, codeVerifier });
    const u = r.user;
    return {
      id: u.id,
      email: u.email,
      emailVerified: u.emailVerified,
      name: [u.firstName, u.lastName].filter(Boolean).join(" ") || u.name || "",
      sessionId: sessionIdOf(r.accessToken),
    };
  }

  async sessionRevoked(userId: string, sessionId: string): Promise<boolean> {
    const { data } = await this.workos.userManagement.listSessions(userId, { limit: 100 });
    // As the old app: only an explicit revocation (sign-out, password reset) ends ours. WorkOS's own
    // expiry follows its dashboard settings, not ours, and a session missing from the first 100
    // is not evidence of anything.
    return data.some((x) => x.id === sessionId && x.status === "revoked");
  }

  logoutUrl(sessionId: string, returnTo: string) {
    return this.workos.userManagement.getLogoutUrl({ sessionId, returnTo });
  }

  async passwordResetUrl(email: string) {
    return (await this.workos.userManagement.createPasswordReset({ email })).passwordResetUrl;
  }
}
