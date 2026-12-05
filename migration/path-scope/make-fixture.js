// Deterministic path/scope fixture shared by the JavaScript and Rust baselines.
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("./fixture-root", import.meta.url));
mkdirSync(root, { recursive: true });
const changed = [
  ...Array.from({ length: 1_500 }, (_, index) => `src/pkg-${String(index % 50).padStart(2, "0")}/file-${index}.txt`),
  ...Array.from({ length: 300 }, (_, index) => `secrets/team-${index % 7}/token-${index}.txt`),
  ...Array.from({ length: 200 }, (_, index) => `docs/page-${index}.md`),
  "package.json",
  ".env",
];
const plans = [
  { lockType: "write", allowedEdits: ["src/**"], forbiddenEdits: ["secrets/**", ".env"], sharedFiles: ["package.json"], serialOnly: ["src/pkg-01/**"] },
  { lockType: "write", allowedEdits: ["docs"], forbiddenEdits: [], sharedFiles: [], serialOnly: ["README.md"] },
  { lockType: "read", allowedEdits: [], forbiddenEdits: ["secrets"], sharedFiles: [], serialOnly: [] },
];
const fixture = { cwd: root, caseMode: process.platform === "win32" ? "insensitive" : "sensitive", changed, plans, literalPatterns: [] };
writeFileSync(fileURLToPath(new URL("./bench-fixture.json", import.meta.url)), JSON.stringify(fixture, null, 2));
console.log(`wrote ${changed.length} files, ${plans.length} plans`);
