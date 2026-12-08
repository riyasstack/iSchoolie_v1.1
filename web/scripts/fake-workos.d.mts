/** Types for scripts/fake-workos.mjs (a local WorkOS stand-in for tests and rehearsals). */
export const FAKE_CLIENT_ID: string;
export const FAKE_API_KEY: string;
export interface FakeWorkOSOptions {
  port?: number;
  clientId?: string;
  apiKey?: string;
  stateFile?: string;
  accessTtlSeconds?: number;
  signOutUri?: string;
  appUrl?: string;
  log?: boolean;
}
export interface FakeWorkOS {
  url: string;
  port: number;
  clientId: string;
  apiKey: string;
  /** Environment that points the WorkOS SDKs at this server. */
  env: Record<string, string>;
  close(): Promise<void>;
}
export function startFakeWorkOS(options?: FakeWorkOSOptions): Promise<FakeWorkOS>;
