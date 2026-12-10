import { describe, expect, it } from "vitest";
import { matches } from "../src/social/policy";

/** The old app's muted-word check (web/src/server/services/policy.ts), kept here to compare with. */
function oldMatches(textLower: string, phraseLower: string): boolean {
  if (phraseLower.startsWith("#") || phraseLower.startsWith("@")) return textLower.includes(phraseLower);
  const escaped = phraseLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\p{L}\\p{N}_])${escaped}($|[^\\p{L}\\p{N}_])`, "u").test(textLower);
}

describe("muted words", () => {
  it("match whole words only, like the old app", () => {
    expect(matches("i love exams", "exam")).toBe(false);
    expect(matches("exam tomorrow", "exam")).toBe(true);
    expect(matches("the exam!", "exam")).toBe(true);
    expect(matches("big_exam", "exam")).toBe(false);
    expect(matches("परीक्षा कल", "परीक्षा")).toBe(true);
    expect(matches("#examweek soon", "#exam")).toBe(true);
  });

  it("agree with the old regular expression on many texts", () => {
    const texts = [
      "", "exam", "exams exam", "pre-exam", "exam.", "(exam)", "examexam exam", "a.b a.b", "a+b", "c++ rocks", "x c++", "über exam", "éexam",
      "😀exam😀", "exam😀", "e x a m", "spoiler: the end", "the end", "theend the end", "end", "a  b", "1exam", "exam1", "café", "café au lait",
    ];
    const phrases = ["exam", "a.b", "a+b", "c++", "the end", "end", "a  b", "é", "café", "x", "😀", "(exam)", "#exam", "@exam"];
    for (const t of texts) for (const p of phrases) expect({ t, p, m: matches(t, p) }).toEqual({ t, p, m: oldMatches(t, p) });
  });
});
