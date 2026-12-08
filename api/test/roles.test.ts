/**
 * The API's copy of the permission and role tables (src/institutions/roles.ts) must stay identical
 * to the website's (web/src/lib/institutions.ts) until the website retires. The database's copy
 * (rls.role_permissions) is checked against it in rls.test.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");
const between = (src: string, start: string, endLineStartingWith: string) => {
  const s = src.indexOf(start);
  const e = src.indexOf("\n", src.indexOf(endLineStartingWith, s));
  if (s < 0 || e < 0) throw new Error(`block "${start}" not found`);
  return src.slice(s, e);
};

const web = read(join(__dirname, "..", "..", "web", "src", "lib", "institutions.ts"));
const api = read(join(__dirname, "..", "src", "institutions", "roles.ts"));

describe("roles", () => {
  it("permissions and role templates match the website's, character for character", () => {
    expect(between(api, "export const PERMISSIONS = [", "export const rolesWith")).toBe(between(web, "export const PERMISSIONS = [", "export const rolesWith"));
  });
  it("guardian categories match the website's", () => {
    expect(between(api, "export const GUARDIAN_SCOPES", "export type GuardianScope")).toBe(between(web, "export const GUARDIAN_SCOPES", "export type GuardianScope"));
  });
});
