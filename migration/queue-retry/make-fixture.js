// Deterministic queue retry-policy fixture shared by the JavaScript and Rust baselines.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const allowlist = ["demo/review@low", "demo/other", "codex/sol", "demo/large"];
const jobs = Array.from({ length: 100 }, (_, index) => ({
  agent: index % 3 === 0 ? "reviewer" : "builder",
  write: index % 2 === 0,
  models: index % 4 === 0 ? ["demo/review@low", "demo/other"] : ["demo/other"],
  maxAttempts: 1 + (index % 10),
}));
writeFileSync(fileURLToPath(new URL("./bench-fixture.json", import.meta.url)), JSON.stringify({ allowlist, jobs }, null, 2));
console.log(`wrote ${jobs.length} jobs`);
