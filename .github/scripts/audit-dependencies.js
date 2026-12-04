import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

const npmScopes = [
  { lockfile: "package-lock.json", scope: "root production", dependencies: "--omit=dev" },
  { lockfile: "package-lock.json", scope: "root including development", dependencies: "--include=dev" },
  {
    lockfile: "opencode/cortexkit-server/package-lock.json",
    scope: "optional OpenCode V1 Gemini",
    dependencies: "--omit=dev",
    legacyPeerDeps: true,
  },
];
const severities = ["info", "low", "moderate", "high", "critical"];

export function auditNpmDependencies({ root, npmCli }) {
  const tracked = execFileSync("git", ["ls-files", "-z", "--", "*package-lock.json", "*npm-shrinkwrap.json"],
    { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean).sort();
  const covered = [...new Set(npmScopes.map(({ lockfile }) => lockfile))].sort();
  if (tracked.join("\0") !== covered.join("\0")) {
    throw new Error(`npm audit scopes do not match tracked lockfiles. Tracked: ${tracked.join(", ")}; covered: ${covered.join(", ")}`);
  }

  const results = npmScopes.map(({ lockfile, scope, dependencies, legacyPeerDeps }) => {
    const identity = { lockfile, scope };
    const result = spawnSync(process.execPath, [npmCli, "audit", dependencies, "--include=optional",
      "--package-lock-only", "--ignore-scripts", "--json", "--audit-level=moderate", ...(legacyPeerDeps ? ["--legacy-peer-deps"] : []),
      "--fetch-retries=1", "--fetch-timeout=20000"], {
      cwd: path.join(root, path.dirname(lockfile)), encoding: "utf8", timeout: 75_000,
      maxBuffer: 8 * 1024 * 1024, windowsHide: true,
    });
    if (result.error || result.signal) {
      return { ...identity, status: "failed", reason: result.error?.code || result.signal };
    }

    let audit;
    try { audit = JSON.parse(result.stdout); }
    catch { return { ...identity, status: "failed", reason: `Invalid npm audit JSON (exit ${result.status})` }; }
    const counts = audit?.metadata?.vulnerabilities;
    if (audit?.error || audit?.auditReportVersion !== 2 || !counts || !audit.vulnerabilities ||
        ![...severities, "total"].every((level) => Number.isSafeInteger(counts[level]) && counts[level] >= 0)) {
      const code = audit?.error?.code;
      return { ...identity, status: "failed", reason: typeof code === "string" && /^[A-Z0-9_]+$/.test(code)
        ? code : `Incomplete npm audit report (exit ${result.status})` };
    }

    const findings = counts.moderate + counts.high + counts.critical > 0;
    if (result.status !== 0 && !(result.status === 1 && findings)) {
      return { ...identity, status: "failed", reason: `Unexpected npm audit exit ${result.status}` };
    }
    return { ...identity, status: findings ? "findings" : "passed", audit };
  });

  return { exitCode: Number(results.some(({ status }) => status !== "passed")), results };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const npmCli = process.env.npm_execpath;
  if (!npmCli || !path.isAbsolute(npmCli)) throw new Error("Run this command with npm run audit:dependencies.");
  const report = auditNpmDependencies({ root: repositoryRoot, npmCli });
  const directory = path.join(repositoryRoot, ".test-logs", "dependency-audit");
  mkdirSync(directory, { recursive: true });
  const reportPath = path.join(directory, "npm.json");
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  for (const { lockfile, scope, status, reason, audit } of report.results) {
    const detail = reason || severities.map((level) => `${level}: ${audit.metadata.vulnerabilities[level]}`).join(", ");
    console.log(`${lockfile} (${scope}) ${status} — ${detail}`);
  }
  console.log(`npm audit report: ${reportPath}`);
  process.exitCode = report.exitCode;
}
