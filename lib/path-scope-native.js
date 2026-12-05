// Optional native path and Scope Contract decisions. The Node adapter supplies the
// filesystem facts the pure Rust module deliberately does not probe: the case mode of
// the workspace and which bracket/brace spellings name an existing literal path.
import { existsSync } from "node:fs";
import path from "node:path";
import { filesystemCaseModeForRoot, normalizeLockPathForCwd } from "./paths.js";

function nativeCaseMode(cwd) {
  return filesystemCaseModeForRoot(cwd);
}

function literalPatterns(patterns, cwd) {
  const result = [];
  const seen = new Set();
  for (const pattern of patterns) {
    const raw = String(pattern || "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (!raw || !cwd || /[*?]/.test(raw) || !existsSync(path.join(cwd, raw))) continue;
    const normalized = normalizeLockPathForCwd(raw, cwd);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

async function runNativePathScope(runNativeCore, request) {
  if (typeof runNativeCore !== "function") return undefined;
  const outcome = await runNativeCore("--path-scope-v1", JSON.stringify(request));
  if (outcome === null || outcome === undefined) return undefined;
  if (!outcome || typeof outcome !== "object" || outcome.ok !== true) return undefined;
  return outcome;
}

export function createPathScopeNative({ runNativeCore = null } = {}) {
  return {
    async assessGroupScope({ cwd, changedFiles, lockPlans }) {
      const patterns = lockPlans.flatMap((plan) => [
        ...(plan.allowedEdits || []),
        ...(plan.forbiddenEdits || []),
        ...(plan.sharedFiles || []),
        ...(plan.serialOnly || []),
      ]);
      const outcome = await runNativePathScope(runNativeCore, {
        operation: "assessGroup",
        cwd: cwd || "",
        caseMode: nativeCaseMode(cwd),
        changedFiles,
        literalPatterns: literalPatterns(patterns, cwd),
        plans: lockPlans.map((plan) => ({
          lockType: plan.lockType,
          allowedEdits: plan.allowedEdits || [],
          forbiddenEdits: plan.forbiddenEdits || [],
          sharedFiles: plan.sharedFiles || [],
          serialOnly: plan.serialOnly || [],
        })),
      });
      return outcome;
    },

    async normalizeContract(contract, { cwd = "" } = {}) {
      const outcome = await runNativePathScope(runNativeCore, {
        operation: "normalizeContract",
        contract,
        cwd,
        caseMode: nativeCaseMode(cwd),
      });
      return outcome?.contract;
    },

    async isWithinAnyPath({ file, allowedPaths, cwd = "" }) {
      const outcome = await runNativePathScope(runNativeCore, {
        operation: "isWithinAnyPath",
        file,
        allowedPaths,
        cwd,
        caseMode: nativeCaseMode(cwd),
        literalPatterns: literalPatterns(allowedPaths, cwd),
      });
      return outcome?.within;
    },

    async unsafeChangedFiles({ changedFiles, allowedPaths, cwd = "" }) {
      const outcome = await runNativePathScope(runNativeCore, {
        operation: "unsafeChangedFiles",
        changedFiles,
        allowedPaths,
        cwd,
        caseMode: nativeCaseMode(cwd),
        literalPatterns: literalPatterns(allowedPaths, cwd),
      });
      return outcome?.files;
    },

    async findSerialOnlyMatches({ paths: candidates, serialPaths, cwd = "" }) {
      const outcome = await runNativePathScope(runNativeCore, {
        operation: "findSerialOnlyMatches",
        paths: candidates,
        serialPaths,
        cwd,
        caseMode: nativeCaseMode(cwd),
        literalPatterns: literalPatterns(serialPaths, cwd),
      });
      return outcome?.matches;
    },

    async overlaps({ pathsA, pathsB, cwd = "" }) {
      const outcome = await runNativePathScope(runNativeCore, {
        operation: "overlaps",
        pathsA,
        pathsB,
        cwd,
        caseMode: nativeCaseMode(cwd),
      });
      return outcome?.overlap ?? null;
    },
  };
}
