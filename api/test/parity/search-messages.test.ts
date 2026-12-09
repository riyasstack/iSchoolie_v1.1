/** Parity: search, typeahead, history, saved searches, trends, and direct messages. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Parity, parityEnabled } from "./harness";

type M = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
const key = () => randomUUID().replace(/-/g, "");

describe.skipIf(!parityEnabled)("parity: search and messages", () => {
  const p = new Parity();
  beforeAll(() => p.start(), 300_000);
  afterAll(() => p.stop());
  const same = async (method: M, path: string, body?: unknown) => {
    const r = await p.both(method, path, body);
    const c = p.compare(r);
    expect(c.new, `${method} ${path}`).toEqual(c.old);
    return r.old.body as { data: any };
  };

  const QUERIES = ["pendulum", "#physics", "from:maya_learns", "to:maya_learns", "@maya_learns", "robot -lab", '"study buddy"', "filter:media", "filter:links", "chess OR jazz", "since:2020-01-01 orbit", "lang:en", "min_faves:2 study", "x", ""];

  it("searches posts and people on every tab, as different people", async () => {
    for (const who of [null, "maya_learns", "jordan_private"]) {
      p.as(who);
      for (const q of QUERIES) {
        for (const f of ["top", "live", "user", "image", "video"]) await same("GET", `/search?q=${encodeURIComponent(q)}&f=${f}`);
      }
      // Not compared: terms matching more people than the old API returned (it took an arbitrary few).
      for (const q of ["maya", "#ph", "@prof", "north", "zzz", ""]) await same("GET", `/search/typeahead?q=${encodeURIComponent(q)}`);
      for (const c of ["", "for-you", "trending", "Learning", "Games", "nope"]) await same("GET", `/explore/trends${c ? `?category=${c}` : ""}`);
    }
  });

  it("recent and saved searches", async () => {
    p.as("theo_math");
    await same("GET", "/search/history");
    await same("GET", "/search?q=chess");
    await same("GET", "/search?q=jazz");
    const h = await same("GET", "/search/history");
    await same("PUT", "/search/saved", { query: "chess" });
    await same("PUT", "/search/saved", { query: "chess" });
    await same("PUT", "/search/saved", { query: "  " });
    await same("DELETE", `/search/history/${h.data.recent[0].id}`);
    await same("DELETE", "/search/saved", { query: "chess" });
    await same("DELETE", "/search/history");
    p.as(null);
    await same("GET", "/search/history");
  });

  it("reads conversations and messages, as members and outsiders", async () => {
    for (const who of ["maya_learns", "prof_lindqvist", "amir_codes", "jordan_private", "omar_runs"]) {
      p.as(who);
      await same("GET", "/conversations");
      await same("GET", "/conversations?box=requests");
      // In no defined order before: compare as a set (everyone followed has fewer than 20 here).
      const r = await p.both("GET", "/dm/recipients");
      const sorted = (b: unknown) => ({ ...(b as object), data: [...(b as { data: { user: { id: string } }[] }).data].sort((x, y) => x.user.id.localeCompare(y.user.id)) });
      const c = p.compare({ old: { ...r.old, body: sorted(r.old.body) }, new: { ...r.new, body: sorted(r.new.body) } });
      expect(c.new).toEqual(c.old);
      await same("GET", "/dm/recipients?q=maya");
    }
    p.as("maya_learns");
    const list = await same("GET", "/conversations");
    for (const c of list.data as { id: string }[]) {
      await same("GET", `/conversations/${c.id}`);
      await same("GET", `/conversations/${c.id}/messages`);
      await same("GET", `/conversations/${c.id}/media`);
      p.as("newbie_nia");
      await same("GET", `/conversations/${c.id}`);
      await same("GET", `/conversations/${c.id}/messages`);
      p.as("maya_learns");
    }
  });

  it("starts conversations, sends, reacts, reads, hides, manages groups", async () => {
    p.as("zara_designs");
    const dm = await same("POST", "/conversations", { handles: ["omar_runs"] });
    await same("POST", "/conversations", { handles: ["omar_runs"] });
    const msgKey = key();
    const m1 = await same("POST", `/conversations/${dm.data.id}/messages`, { text: "Hi Omar!", mediaIds: [], sharedPostId: null, clientKey: msgKey });
    await same("POST", `/conversations/${dm.data.id}/messages`, { text: "Hi Omar!", mediaIds: [], sharedPostId: null, clientKey: msgKey });
    await same("POST", `/conversations/${dm.data.id}/messages`, { text: "", mediaIds: [], sharedPostId: null, clientKey: key() });
    p.as("omar_runs");
    await same("GET", "/conversations?box=requests");
    await same("POST", `/conversations/${dm.data.id}/request`, { action: "accept" });
    await same("PUT", `/messages/${m1.data.id}/reaction`, { emoji: "🔥" });
    await same("PUT", `/messages/${m1.data.id}/reaction`, { emoji: "🦄" });
    await same("POST", `/conversations/${dm.data.id}/read`);
    await same("PATCH", `/conversations/${dm.data.id}`, { muted: true, draft: "typing…" });
    await same("DELETE", `/messages/${m1.data.id}`);
    await same("GET", `/conversations/${dm.data.id}/messages`);
    await same("POST", `/conversations/${dm.data.id}/typing`);
    await same("DELETE", `/conversations/${dm.data.id}`);
    await same("GET", "/conversations");
    p.as("zara_designs");
    const grp = await same("POST", "/conversations", { handles: ["omar_runs", "eli_photos"], name: "Design crew" });
    await same("PATCH", `/conversations/${grp.data.id}`, { name: "Design + photo" });
    await same("POST", `/conversations/${grp.data.id}/members`, { handles: ["sofia_chess"] });
    await same("DELETE", `/conversations/${grp.data.id}/members/eli_photos`);
    await same("GET", `/conversations/${grp.data.id}/messages`);
    p.as("sofia_chess");
    await same("DELETE", `/conversations/${grp.data.id}/members/omar_runs`);
    await same("DELETE", `/conversations/${grp.data.id}`);
    p.as("zara_designs");
    await same("DELETE", `/conversations/${grp.data.id}`);
    p.as("omar_runs");
    await same("GET", `/conversations/${grp.data.id}`);
    // Refusals: blocked, suspended, following-only, yourself.
    p.as("maya_learns");
    await same("POST", "/conversations", { handles: ["suspended_acct"] });
    await same("POST", "/conversations", { handles: ["maya_learns"] });
    await same("POST", "/conversations", { handles: ["nobody_here"] });
  });
});
