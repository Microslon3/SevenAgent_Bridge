// Optional native queue retry-policy and backoff decisions.
async function runNativeRetry(runNativeCore, request) {
  if (typeof runNativeCore !== "function") return undefined;
  const outcome = await runNativeCore("--queue-retry-v1", JSON.stringify(request));
  if (outcome === null || outcome === undefined) return undefined;
  if (!outcome || typeof outcome !== "object" || typeof outcome.ok !== "boolean") return undefined;
  return outcome;
}

export function createQueueRetryNative({ runNativeCore = null } = {}) {
  return {
    async validateJobRetryPolicy(job, { allowlist = [], sanitizedReaderAgent = "" } = {}) {
      const outcome = await runNativeRetry(runNativeCore, {
        operation: "validatePolicy", job, allowlist, sanitizedReaderAgent,
      });
      if (!outcome) return undefined;
      if (outcome.ok) return { ok: true, policy: outcome.policy };
      return { ok: false, errorType: outcome.errorType, error: outcome.error };
    },

    async applyRetryPolicyToJob(job, parentJobId = "", {
      queueMode = "", hasWriteIntent = false, allowlist = [], sanitizedReaderAgent = "",
    } = {}) {
      const outcome = await runNativeRetry(runNativeCore, {
        operation: "applyPolicy", job, parentJobId, queueMode, hasWriteIntent,
        allowlist, sanitizedReaderAgent,
      });
      if (!outcome) return undefined;
      if (outcome.ok) return { ok: true, policy: outcome.policy, job: outcome.job };
      return { ok: false, errorType: outcome.errorType, error: outcome.error };
    },

    async autoIntegrationRetryDelayMs(round) {
      const outcome = await runNativeRetry(runNativeCore, {
        operation: "autoIntegrationDelay", round, selfTest: process.argv.includes("--self-test"),
      });
      return typeof outcome?.delayMs === "number" ? outcome.delayMs : undefined;
    },

    async infraRetryAt(infraRetries, nowMs = Date.now()) {
      const outcome = await runNativeRetry(runNativeCore, { operation: "infraRetryAt", infraRetries, nowMs });
      return typeof outcome?.atMs === "number" ? outcome.atMs : undefined;
    },

    async blockedBackoff(count, pollMs) {
      const outcome = await runNativeRetry(runNativeCore, { operation: "blockedBackoff", count, pollMs });
      return typeof outcome?.delayMs === "number" ? outcome.delayMs : undefined;
    },

    async requeueIdempotencyKey(original, sequence) {
      const outcome = await runNativeRetry(runNativeCore, { operation: "requeueKey", original, sequence });
      return typeof outcome?.key === "string" ? outcome.key : undefined;
    },

    async modelLabel(summary) {
      const outcome = await runNativeRetry(runNativeCore, { operation: "modelLabel", summary });
      return typeof outcome?.label === "string" ? outcome.label : undefined;
    },

    async decisionPending(record, hasRequest) {
      const outcome = await runNativeRetry(runNativeCore, { operation: "decisionPending", record, hasRequest });
      return typeof outcome?.pending === "boolean" ? outcome.pending : undefined;
    },

    async pausedUntil(pauseKeys, pauses) {
      const outcome = await runNativeRetry(runNativeCore, {
        operation: "pausedUntil", pauseKeys, pauses: Object.fromEntries([...pauses]),
      });
      return typeof outcome?.untilMs === "number" ? outcome.untilMs : undefined;
    },

    async chooseRetryModel(policy, attempt, failed, {
      activeProviderPauses, providerKeyForMetadata, modelPauseKeyForMetadata,
      quotaGroupProviderKeys = () => [], queueBlockedPollMs = 0,
    }) {
      const models = Array.isArray(policy?.models) ? policy.models : [];
      const candidates = models.length
        ? models.map((_, index) => models[(attempt + index) % models.length])
        : [{ spec: "", provider: failed?.configuredProvider || "", model: failed?.configuredModel || "" }];
      let pauses;
      try { pauses = await activeProviderPauses(); }
      catch { return undefined; }
      const candidatesWithKeys = candidates.map((candidate) => {
        const profileId = failed?.runnerProfile || failed?.codexProfile || "";
        const metadata = { provider: candidate.provider, model: candidate.model, ...(profileId ? { profileId } : {}) };
        const pauseKeys = [providerKeyForMetadata(metadata), modelPauseKeyForMetadata(metadata),
          ...quotaGroupProviderKeys(metadata)].filter(Boolean);
        return { spec: candidate.spec, provider: candidate.provider, pauseKeys };
      });
      const outcome = await runNativeRetry(runNativeCore, {
        operation: "chooseModel", candidates: candidatesWithKeys,
        pauses: Object.fromEntries([...pauses]), nowMs: Date.now(),
      });
      if (!outcome) return undefined;
      return { spec: outcome.spec, startAfter: outcome.startAfterMs ? new Date(outcome.startAfterMs).toISOString() : "" };
    },

    async nextQueueScheduleDelay(records, hasCapacity, progressed, pollMs) {
      const outcome = await runNativeRetry(runNativeCore, {
        operation: "nextScheduleDelay",
        records: records.map((record) => ({
          status: record?.status || "",
          queueBlockedRetryAt: record?.queueBlockedRetryAt || 0,
        })),
        hasCapacity, progressed, nowMs: Date.now(), pollMs,
      });
      return outcome && "delayMs" in outcome ? outcome.delayMs : undefined;
    },
  };
}
