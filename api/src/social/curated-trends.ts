/**
 * Editorial trends shown on Explore, labelled "curated" (never presented as measured). A copy of
 * CURATED_TRENDS in web/src/server/seed/fixtures.ts; test/curated-trends.test.ts keeps them equal.
 */
export const CURATED_TRENDS: { label: string; query: string; category: string; context: string }[] = [
  { label: "Observing night", query: "#astronomy", category: "Science", context: "Astronomy club meets Saturday at the east field" },
  { label: "Midterms", query: "midterm", category: "Learning", context: "Study tips and lab reminders" },
  { label: "#FirstPost", query: "#FirstPost", category: "Community", context: "New members introduce themselves" },
  { label: "Science fair", query: "science fair", category: "Learning", context: "Registration closes Friday" },
  { label: "New soccer pitch", query: "soccer pitch", category: "Sports", context: "Faculty vs. students on Monday" },
  { label: "Compost bins", query: "compost", category: "Community", context: "Back at the cafeteria" },
  { label: "Jazz band", query: "jazz", category: "Arts", context: "Rehearsal highlights" },
  { label: "#chess", query: "#chess", category: "Games", context: "Monday puzzle" },
];
