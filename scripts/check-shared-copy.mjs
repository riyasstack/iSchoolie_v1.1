// Until web/ (the old Next.js site) retires, shared/src is a copy of web/src/shared. This check
// fails when the two copies differ, so a fix made in one place can't silently miss the other.
// Usage: node scripts/check-shared-copy.mjs
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const oldDir = join(root, "web", "src", "shared");
const newDir = join(root, "shared", "src");

const files = (dir) => readdirSync(dir).filter((f) => f.endsWith(".ts")).sort();
// Compare text, ignoring Windows/Unix line endings, and ignoring whole lines that are only a
// reviewed security-scanner exception ("// nosemgrep: <rule> -- <reason>"). Those exist only in
// shared/ (web/ stays untouched); comments never change behaviour, everything else must match.
const read = (path) =>
  readFileSync(path, "utf8")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => !/^\s*\/\/ nosemgrep: \S+ -- .+$/.test(line))
    .join("\n");

const a = files(oldDir);
const b = files(newDir);
const problems = [];
for (const f of new Set([...a, ...b])) {
  if (!a.includes(f)) problems.push(`only in shared/src: ${f}`);
  else if (!b.includes(f)) problems.push(`only in web/src/shared: ${f}`);
  else if (read(join(oldDir, f)) !== read(join(newDir, f))) problems.push(`different: ${f}`);
}

if (problems.length) {
  console.error("shared/src and web/src/shared must stay identical until web/ retires:");
  for (const p of problems) console.error(`  - ${p}`);
  console.error("Make the same change in both places.");
  process.exit(1);
}
console.log(`shared/src matches web/src/shared (${a.length} files).`);
