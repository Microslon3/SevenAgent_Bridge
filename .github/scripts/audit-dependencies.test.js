import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { auditNpmDependencies, repositoryRoot } from "./audit-dependencies.js";

const fakeAuditor = String.raw`
  const path = require("node:path");
  const flags = process.argv.slice(2);
  for (const required of ["audit", "--package-lock-only", "--ignore-scripts", "--json", "--audit-level=moderate"]) {
    if (!flags.includes(required)) process.exit(2);
  }
  const mode = path.basename(process.cwd()) === "cortexkit-server" ? "opencode"
    : flags.includes("--include=dev") ? "development" : "production";
  if (mode !== "development" && !flags.includes("--omit=dev")) process.exit(2);
  if ((mode === "opencode") !== flags.includes("--legacy-peer-deps")) process.exit(2);
  const scenario = SCENARIO[mode];
  if (scenario === "registry") {
    console.log(JSON.stringify({ error: { code: "EAI_AGAIN" } }));
    process.exit(1);
  }
  const moderate = scenario === "moderate" ? 1 : 0;
  const low = scenario === "low" ? 1 : 0;
  console.log(JSON.stringify({
    auditReportVersion: 2,
    metadata: { vulnerabilities: { info: 0, low, moderate, high: 0, critical: 0, total: low + moderate } },
    vulnerabilities: moderate || low ? { fixture: { severity: scenario } } : {},
  }));
  process.exit(moderate);
`;

async function auditFixture(t, scenario) {
  const directory = await mkdtemp(path.join(tmpdir(), "bridge-audit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const npmCli = path.join(directory, "fake-auditor.cjs");
  await writeFile(npmCli, fakeAuditor.replace("SCENARIO", JSON.stringify(scenario)));
  return auditNpmDependencies({ root: repositoryRoot, npmCli });
}

test("audits every tracked npm lockfile and shows scopes separately", async (t) => {
  const report = await auditFixture(t, { production: "low", development: "moderate", opencode: "moderate" });
  assert.equal(report.exitCode, 1);
  assert.deepEqual(report.results.map(({ lockfile, scope, status }) => [lockfile, scope, status]), [
    ["package-lock.json", "root production", "passed"],
    ["package-lock.json", "root including development", "findings"],
    ["opencode/cortexkit-server/package-lock.json", "optional OpenCode V1 Gemini", "findings"],
  ]);
  assert.equal(report.results[0].audit.metadata.vulnerabilities.low, 1);
});

test("an unavailable registry fails individually and later lockfiles are still audited", async (t) => {
  const report = await auditFixture(t, { production: "registry" });
  assert.equal(report.exitCode, 1);
  assert.deepEqual(report.results.map(({ status }) => status), ["failed", "passed", "passed"]);
  assert.match(report.results[0].reason, /EAI_AGAIN/);
  assert.equal(report.results[0].audit, undefined);
});
