/**
 * Runs database work as one person, in one transaction.
 *
 * Row-level security (drizzle/0001_row_level_security.sql) decides what each query may see and
 * change from settings made here with SET LOCAL (set_config(..., true)). They end with the
 * transaction, so a pooled connection never carries one request's identity into the next, and
 * a query made outside withActor() sees nothing.
 *
 * Every value is sent as a query parameter, never spliced into SQL.
 */
import { sql } from "drizzle-orm";
import type { Db } from "./client";

export interface RequestActor {
  /** The workspace of the request (the live network). */
  workspaceId: string;
  /** The signed-in person, or null for a visitor who isn't signed in. */
  userId: string | null;
}

/**
 * Lookups that happen before someone is known or connected, each opening exactly one door:
 * the server sets only the ones the current request needs, after checking them itself.
 */
export interface Lookups {
  /** The WorkOS user id the server has just verified: finds that person's identity row. */
  authSubject?: string;
  /** Hash of the session token the app sent. */
  sessionTokenHash?: string;
  /** Hash of the one-time sign-in code the app is exchanging. */
  sessionCodeHash?: string;
  /** Hash of the guardian invitation code typed: shows that one invitation and its student. */
  guardianCodeHash?: string;
  /** Hash of the consent code an under-18 member gave a guardian: shows that one request. */
  consentCodeHash?: string;
  // Enrollment codes need no setting: rls.use_enrollment_code() uses one up without showing the record.
}

const LOOKUP_SETTINGS: Record<keyof Lookups, string> = {
  authSubject: "app.auth_subject",
  sessionTokenHash: "app.session_token_hash",
  sessionCodeHash: "app.session_code_hash",
  guardianCodeHash: "app.guardian_code_hash",
  consentCodeHash: "app.consent_code_hash",
};

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export async function withActor<T>(db: Db, actor: RequestActor, work: (tx: Tx) => Promise<T>, lookups: Lookups = {}): Promise<T> {
  if (!actor.workspaceId) throw new Error("withActor needs a workspace.");
  const settings: Array<[string, string]> = [
    ["app.workspace_id", actor.workspaceId],
    ["app.user_id", actor.userId ?? ""],
    ...(Object.keys(LOOKUP_SETTINGS) as Array<keyof Lookups>).map((k): [string, string] => [LOOKUP_SETTINGS[k], lookups[k] ?? ""]),
  ];
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT ${sql.join(settings.map(([name, value]) => sql`set_config(${name}, ${value}, true)`), sql`, `)}`);
    return work(tx);
  });
}
