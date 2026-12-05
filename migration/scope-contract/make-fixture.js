// Deterministic Scope Contract fixture shared by the JavaScript and Rust baselines.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { normalizeScopeContract } from "../../lib/scope-contract.js";

const owners = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [
  `src/pkg-${String(index).padStart(2, "0")}`,
  index % 2 === 0 ? "builder" : "reviewer",
]));
const rawPolicy = {
  version: 1,
  owners,
  sharedFiles: ["src/shared/**"],
  contracts: ["contracts/**"],
  serialOnly: ["src/index.js"],
  forbiddenEdits: ["private/**"],
  finalValidationCommand: "npm test",
  requiresWorktrees: true,
};
const jobs = Array.from({ length: 200 }, (_, index) => ({
  agent: index % 2 === 0 ? "builder" : "reviewer",
  write: index % 2 === 0,
  ...(index % 3 === 0 ? { scope: { write: [`src/pkg-${String(index % 20).padStart(2, "0")}`] } } : {}),
  ...(index % 5 === 0 ? { delegation: { allowedEdits: [`src/pkg-${String(index % 20).padStart(2, "0")}/file.js`], validationCommand: "node check.js" } } : {}),
}));
const contract = normalizeScopeContract({
  agent: "builder",
  cwd: "",
  scopeContract: {
    agent: "builder", role: "owner", mode: "write",
    scope: { read: ["src"], write: ["src"], forbidden: ["private"] },
    allowedEdits: ["src"], shared: ["package.json"], serialOnly: ["README.md"],
    validationCommand: "npm test", actions: ["build"], selfCheckCommands: ["node check.js"],
  },
});
const fixture = { rawPolicy, jobs, contract };
writeFileSync(fileURLToPath(new URL("./bench-fixture.json", import.meta.url)), JSON.stringify(fixture, null, 2));
console.log(`wrote ${jobs.length} jobs`);
