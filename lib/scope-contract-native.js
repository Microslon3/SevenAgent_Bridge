// Optional native Scope Contract policy application and prompt formatting.
import { normalizeList } from "./paths.js";
import {
  applyProjectPolicyToJobs,
  formatScopeContractForPrompt,
  normalizeProjectAgentPolicy,
} from "./scope-contract.js";

async function runNativeScope(runNativeCore, request) {
  if (typeof runNativeCore !== "function") return undefined;
  const outcome = await runNativeCore("--scope-contract-v1", JSON.stringify(request));
  if (outcome === null || outcome === undefined) return undefined;
  if (!outcome || typeof outcome !== "object" || typeof outcome.ok !== "boolean") return undefined;
  return outcome;
}

export function createScopeContractNative({ runNativeCore = null } = {}) {
  return {
    async normalizeProjectAgentPolicy(raw) {
      const outcome = await runNativeScope(runNativeCore, { operation: "normalizePolicy", raw });
      if (outcome?.ok === true && outcome.policy) return outcome.policy;
      return normalizeProjectAgentPolicy(raw);
    },

    async applyProjectPolicyToJobs(jobs, policy, { allowOwnershipInference = false } = {}) {
      const outcome = await runNativeScope(runNativeCore, {
        operation: "applyPolicy", jobs, policy, allowOwnershipInference,
      });
      if (outcome?.ok === true && Array.isArray(outcome.jobs)) return outcome.jobs;
      return applyProjectPolicyToJobs(jobs, policy, { allowOwnershipInference });
    },

    async formatScopeContractForPrompt(contract, { spell = (values) => normalizeList(values) } = {}) {
      if (!contract) return "";
      const values = [
        contract.scope?.read, contract.scope?.write, contract.scope?.forbidden,
        contract.allowedEdits, contract.shared, contract.serialOnly,
      ].flatMap((value) => normalizeList(value)).filter((value) => typeof value === "string");
      const spellMap = Object.fromEntries(values.map((value) => [value, spell([value])[0] || value]));
      const outcome = await runNativeScope(runNativeCore, {
        operation: "formatContract", contract, spellMap,
      });
      if (outcome?.ok === true && typeof outcome.text === "string") return outcome.text;
      return formatScopeContractForPrompt(contract, spell);
    },
  };
}
