// OpenCode run: spawning an agent under the provider lease, idle and rate-limit watchdogs, read-only retries.
// Extracted from server.js in modularization round M-001.

import { roleModelFallbackRequirement, runBuilderModelFallback, sumOpenCodeUsage } from "../bin/builder-model-fallback.js";
import { failureSummary, redactLikelySecrets, redactSensitiveText } from "./redaction.js";
import { interruptProviderOperation } from "./provider-wait.js";
import { v2ModelEvents } from "./opencode-v2.js";
import { isWithinAnyPath, normalizePathForCompare } from "./paths.js";
import { parseProviderRoutes, selectApprovedProviderRoute } from "./provider-route.js";
import { REPOSITORY_READ_TOOLS, REPOSITORY_WRITE_TOOLS } from "./scoped-read.js";
import { MAX_PAYLOAD_STDIN_BYTES, validPayloadStdin } from "./process-input.js";
import { resolveUsageBudget, startUsageBudgetAttempt, usageBudgetRefusalResult } from "./usage-budget.js";

const EVENT_PARSE_MEMO_MAX_ENTRIES = 512;
const EVENT_PARSE_MEMO_MAX_CHARS = 512 * 1024;

// Keep parsed events only for this attempt. Each consumer still sees every line,
// including duplicates, malformed input and a final line without a newline.
export function createEventParseMemo() {
  const parsed = [];
  let chars = 0;
  return function createEventReader() {
    let index = 0;
    return line => {
      // Replays start at the beginning. An offset alone cannot identify a line
      // because truncation, whitespace and model evidence can change the stream.
      const position = index++;
      const cached = parsed[position];
      if (cached && cached.line === line) return cached.event;
      const event = JSON.parse(line);
      if (!cached && position < EVENT_PARSE_MEMO_MAX_ENTRIES && chars + line.length <= EVENT_PARSE_MEMO_MAX_CHARS) {
        parsed[position] = { line, event };
        chars += line.length;
      }
      return event;
    };
  };
}

// Runtime dependencies are supplied by the server so imports do not initialize bridge state.
export function createOpenCodeRunRuntime({ CONFIG, openLockDb = null, closeDb = () => {}, usageBudgetStatePath = null, MCP_CONTRACTOR_ORCHESTRATOR_AGENT, MCP_SANITIZED_READER_AGENT, MCP_SANITIZED_READER_PROFILE, OPENCODE_EXE, acquireProviderLease, agentIdleTimeoutForModel, allowlistedModelOverride, applyModelOverrideToMetadata, applyRateLimitOutcome, buildOpenCodeEnv, classifyResultError, clearAgentActivity, combineAbortSignals, commandShape, containmentRecord, createIsolatedOpenCodeRuntime, createAttestedOpenCodeRuntime, defaultWriteAgentTimeoutMs, delayWithSignal, detectsOpenCodeFallback, effectiveReadOnlyMetadataError, emptyOpenCodeUsage, getOpenCodeWorkerProfile = () => null, inspectOpenCodeEventStream, isManagedReadOnlyAgent, isManagedWriter = () => false, isTimeoutResult, logEvent, maxReadOnlyAgentRetries, mergeHeavyToolCalls, modelPauseKeyForMetadata, noteAgentActivity, nowMs, openCodeCommandLineLengthError, openCodeRunArgs, parseDependencyRequest, providerKeyForMetadata, providerSlotWaitStorage, providerSlotWaitingJobs, quarantineProviderLease, quotaGroupProviderKeys = () => [], rateLimitPauseReason, readAgentDebugMetadata, readAgentDebugMetadataUncached, reattestAgentMetadata = null, recordProviderCooldown, recordRateLimitPause, releaseProviderLease, runSpawnCommand, startProviderLeaseHeartbeat, summarizeStderr, timeoutForAgent, verifyExternalPluginPolicy, wipeIsolatedOpenCodeRuntime, externalRunnerSelection = () => null, runExternalCli = null }) {
async function runOpenCode(agent, prompt, cwd, dryRun = false, timeoutMs = defaultWriteAgentTimeoutMs, {
  signal = null,
  agentMetadata = null,
  metadataPolicyOptions = {},
  forcePure = false,
  readScope = null,
  routedRepositoryReader = false,
  routedWriter = false,
  routedSanitizedReader = false,
  providerRoutePolicy = process.env.CODEX_OPENCODE_PROVIDER_ROUTES,
  onSpawn = null,
  onSupervisorHeartbeat = null,
  maxWaitMs,
  waitBudget = null,
  usageBudget = null,
} = {}) {
  const workDir = cwd || process.cwd();
  const started = nowMs();
  let routes;
  if (providerRoutePolicy !== undefined) {
    try { routes = parseProviderRoutes(providerRoutePolicy); }
    catch (error) { return providerRouteFailure(error); }
    if ((!readScope && !routedRepositoryReader && !routedWriter && !routedSanitizedReader)
      || (CONFIG.openCodeCliMajor === "2" && (!readScope || routedRepositoryReader || routedWriter || routedSanitizedReader))) return unsupportedProviderRoute();
  }
  const restrictedRuntime = Boolean(readScope || routes);
  const workerPolicyError = routedWriter ? "provider_route_writer_policy_unverified"
    : readScope ? "scope_read_policy_unverified" : "provider_route_reader_policy_unverified";
  forcePure ||= restrictedRuntime;
  const metadataResult = agentMetadata || await readAgentDebugMetadata(agent, workDir, { forcePure });
  let configuredMetadata = metadataResult?.metadata || null;
  const requestedModel = metadataPolicyOptions.modelRequirement;
  const modelOverride = routedSanitizedReader ? null : allowlistedModelOverride(requestedModel, agent);
  const routeRequirement = routedSanitizedReader ? MCP_SANITIZED_READER_PROFILE : requestedModel;
  if (routedSanitizedReader && (configuredMetadata?.mode !== routeRequirement.mode
    || (requestedModel && (requestedModel.provider !== routeRequirement.provider
      || requestedModel.model !== routeRequirement.model || (requestedModel.variant !== undefined && requestedModel.variant !== routeRequirement.variant))))) {
    return providerRouteFailure({ errorType: "provider_route_model_rejected", message: "Sanitized V1 execution requires its pinned provider, model and variant." });
  }
  if (routes && routedRepositoryReader && configuredMetadata?.repositoryReadToolsAllowed !== true) {
    return providerRouteFailure({ errorType: workerPolicyError, message: "The original role did not attest unrestricted read, glob and grep permissions." });
  }
  if (routes && routedWriter && (!configuredMetadata?.canEdit || !configuredMetadata.protectedEditsDenied)) {
    return providerRouteFailure({ errorType: workerPolicyError, message: "The original role did not attest edits with protected paths denied." });
  }
  if (routes) {
    try { selectApprovedProviderRoute(routes, applyModelOverrideToMetadata(configuredMetadata, modelOverride), routeRequirement); }
    catch (error) { return providerRouteFailure(error); }
  }

  if (dryRun) {
    configuredMetadata = applyModelOverrideToMetadata(configuredMetadata, modelOverride);
    return {
      stdout: "",
      stderr: "",
      exitCode: 0,
      durationMs: 0,
      commandShape: commandShape(agent, configuredMetadata, { forcePure }),
      dryRun: true,
      timeoutMs,
      timedOut: false,
      errorType: null,
      openCodeFallbackDetected: false,
      openCodeApiErrorDetected: false,
      recoveredTransientProviderError: false,
      providerWarningType: "",
      providerRetryWarningCount: 0,
      usage: emptyOpenCodeUsage(),
      assistantFinalResponseDetected: true,
      providerErrorType: "",
      toolOutcomes: [],
      configuredProvider: configuredMetadata?.provider || "",
      configuredModel: configuredMetadata?.model || "",
      configuredVariant: configuredMetadata?.variant || "",
      runtimeObservedProvider: "",
      runtimeObservedModel: "",
      modelFallbackAllowed: false,
    };
  }

  const pluginPolicy = forcePure
    ? { ok: true, mode: "pure", plugins: [] }
    : metadataResult?.pluginPolicy?.ok ? metadataResult.pluginPolicy : await verifyExternalPluginPolicy(workDir);
  if (!pluginPolicy.ok) {
    return {
      stdout: "",
      stderr: pluginPolicy.error,
      exitCode: "plugin_policy_rejected",
      durationMs: nowMs() - started,
      commandShape: commandShape(agent, configuredMetadata, { forcePure }),
      dryRun: false,
      timeoutMs,
      errorType: pluginPolicy.errorType,
      assistantFinalResponseDetected: false,
      providerErrorType: "",
      toolOutcomes: [],
      configuredProvider: configuredMetadata?.provider || "",
      configuredModel: configuredMetadata?.model || "",
      configuredVariant: configuredMetadata?.variant || "",
      modelFallbackAllowed: false,
    };
  }

  const stdinText = String(prompt ?? "");
  // Refuse an oversized payload before taking a provider slot.
  const preflightArgs = openCodeRunArgs(agent, applyModelOverrideToMetadata(configuredMetadata, modelOverride), { forcePure });
  const promptLengthError = !validPayloadStdin(stdinText)
    ? `The OpenCode standard-input prompt exceeds ${MAX_PAYLOAD_STDIN_BYTES} UTF-8 bytes.`
    : openCodeCommandLineLengthError(OPENCODE_EXE, preflightArgs);
  if (promptLengthError) {
    return {
      stdout: "",
      stderr: promptLengthError,
      exitCode: "prompt_too_long",
      durationMs: nowMs() - started,
      commandShape: commandShape(agent, configuredMetadata, { forcePure }),
      dryRun: false,
      timeoutMs,
      errorType: "prompt_too_long",
      assistantFinalResponseDetected: false,
      providerErrorType: "",
      toolOutcomes: [],
      configuredProvider: configuredMetadata?.provider || "",
      configuredModel: configuredMetadata?.model || "",
      configuredVariant: configuredMetadata?.variant || "",
      modelFallbackAllowed: false,
    };
  }

  // Attestation before the slot (log.md B-161): the uncached plugin-policy and agent reads below
  // are two to three OpenCode cold starts (30 to 60 s on a busy host). They used to run with the
  // provider slot already held and counted against the run budget. They now run before the slot
  // request; a slot wait longer than CODEX_OPENCODE_ATTESTATION_REVALIDATE_AFTER_MS repeats them
  // with the slot held, so the gap between the last read and the launch stays bounded.
  const revalidateAfterMs = Math.max(0, Number(CONFIG.attestationRevalidateAfterMs ?? 60_000) || 0);
  let isolatedRuntime = null;
  const failBeforeSpawn = async ({ exitCode, errorType, stderr, lease = null, stopHeartbeat = null, extra = {} }) => {
    await isolatedRuntime?.routeGateway?.close();
    const cleanup = isolatedRuntime ? await wipeIsolatedOpenCodeRuntime(isolatedRuntime.root) : { ok: true, error: "" };
    isolatedRuntime = null;
    if (stopHeartbeat) await stopHeartbeat();
    if (lease) await releaseProviderLease(lease);
    return {
      stdout: "",
      stderr: cleanup.ok ? stderr : `Isolated OpenCode runtime cleanup failed: ${cleanup.error}`,
      exitCode: cleanup.ok ? exitCode : "isolated_runtime_cleanup_failed",
      durationMs: nowMs() - started,
      commandShape: commandShape(agent, configuredMetadata, { forcePure }),
      dryRun: false,
      timeoutMs,
      errorType: cleanup.ok ? errorType : "isolated_runtime_cleanup_failed",
      agentNeverStarted: true,
      agentTimeoutSpentMs: 0,
      assistantFinalResponseDetected: false,
      providerErrorType: "",
      toolOutcomes: [],
      configuredProvider: configuredMetadata?.provider || "",
      configuredModel: configuredMetadata?.model || "",
      configuredVariant: configuredMetadata?.variant || "",
      modelFallbackAllowed: false,
      ...extra,
    };
  };
  // The last read before spawn. B-171: when the attestation the job arrived with (the worktree or
  // discovery read, `metadataResult`) was read fresh within CODEX_OPENCODE_ATTESTATION_FINAL_MAX_AGE_MS
  // and the cache fingerprint (config dir, agent and skill files, plugin manifest, the OpenCode
  // executable) is unchanged, that result is reused through `reattestAgentMetadata`; otherwise, and
  // always for a pure (isolated) runtime or with the setting at 0, the read bypasses the cache as
  // it did before, including the plugin-policy probe.
  const finalMaxAgeMs = Math.max(0, Number(CONFIG.attestationFinalMaxAgeMs ?? 0) || 0);
  let finalAttestationCached = false;
  const attestForSpawn = async (attestationSignal = signal) => {
    attestationSignal?.throwIfAborted();
    if (restrictedRuntime) {
      if (routes && !await isolatedRuntime.attestProvider()) {
        return { ok: false, exitCode: "provider_route_worker_config_unverified", errorType: "provider_route_worker_config_unverified",
          stderr: "OpenCode did not attest the configured Bridge gateway. The worker was not started." };
      }
      attestationSignal?.throwIfAborted();
      if (!await isolatedRuntime.attest()) {
        return { ok: false, exitCode: workerPolicyError, errorType: workerPolicyError,
          stderr: "OpenCode did not attest the job's tool policy with a default deny. The worker was not started." };
      }
      attestationSignal?.throwIfAborted();
      if (routes) logEvent("info", "provider.route_attested", isolatedRuntime.routeGateway.evidence());
      return { ok: true, metadata: applyModelOverrideToMetadata(metadataResult.metadata, modelOverride) };
    }
    let metadata;
    if (!forcePure && finalMaxAgeMs > 0 && typeof reattestAgentMetadata === "function" && metadataResult?.attestationKey) {
      metadata = await reattestAgentMetadata(agent, workDir, metadataResult, { maxAgeMs: finalMaxAgeMs });
      attestationSignal?.throwIfAborted();
      finalAttestationCached = Boolean(metadata?.attestationCacheHit);
      if (metadata?.ok && !metadata.pluginPolicy?.ok && !metadata.attestationCacheHit) {
        // A fresh read without a verified plugin policy is not a complete attestation.
        metadata = null;
      }
    }
    if (!metadata) {
      finalAttestationCached = false;
      const pluginPolicy = forcePure ? { ok: true, mode: "pure", plugins: [] } : await verifyExternalPluginPolicy(workDir);
      attestationSignal?.throwIfAborted();
      if (!pluginPolicy.ok) {
        return { ok: false, exitCode: "plugin_policy_rejected", errorType: pluginPolicy.errorType, stderr: pluginPolicy.error };
      }
      metadata = await readAgentDebugMetadataUncached(agent, workDir, {
        forcePure,
        runtimeContext: isolatedRuntime,
        verifiedPluginPolicy: pluginPolicy,
      });
      attestationSignal?.throwIfAborted();
    }
    const metadataError = effectiveReadOnlyMetadataError(metadata, null, {
      expectedAgent: agent,
      expectedMode: configuredMetadata?.mode || "",
      expectedMetadata: configuredMetadata,
      ...metadataPolicyOptions,
    });
    if (metadataError) {
      return { ok: false, exitCode: "agent_policy_rejected", errorType: metadataError.errorType, stderr: metadataError.error };
    }
    return { ok: true, metadata: applyModelOverrideToMetadata(metadata.metadata, modelOverride) };
  };
  if (forcePure) {
    try {
      isolatedRuntime = restrictedRuntime
        ? await createAttestedOpenCodeRuntime({
          cwd: workDir, agent, metadata: applyModelOverrideToMetadata(configuredMetadata, modelOverride), readScope,
          routedWriter, routedSanitizedReader, routes, modelRequirement: routeRequirement, signal,
        })
        : await createIsolatedOpenCodeRuntime({ requireAuth: true });
    } catch (error) {
      return failBeforeSpawn({
        exitCode: error.errorType || "isolated_runtime_setup_failed",
        errorType: error.errorType || (readScope ? "scope_read_setup_failed" : "isolated_runtime_setup_failed"),
        stderr: `Isolated OpenCode runtime setup failed: ${redactSensitiveText(error.message || String(error))}`,
      });
    }
  }
  const preLeaseAttestationStarted = nowMs();
  let preLeaseAttestation;
  try {
    preLeaseAttestation = await interruptProviderOperation(attestForSpawn, { signal });
  } catch (error) {
    if (error?.code === "PROVIDER_CONCURRENCY_CANCELLED") return failBeforeSpawn({ exitCode: "agent_cancelled", errorType: "agent_cancelled", stderr: error.message });
    if (restrictedRuntime) return failBeforeSpawn({ exitCode: workerPolicyError, errorType: workerPolicyError,
      stderr: "The worker policy check could not complete. The worker was not started." });
    throw error;
  }
  if (!preLeaseAttestation.ok) return failBeforeSpawn(preLeaseAttestation);
  configuredMetadata = preLeaseAttestation.metadata;
  const preLeaseAttestationMs = Math.round(nowMs() - preLeaseAttestationStarted);

  // The slot belongs to the provider that will actually run: with a model override (or the
  // builder's Gemini fallback) the managed profile's provider is not the one spawned, and
  // counting the run against it over-subscribed the real provider. The key comes from the
  // attested metadata, which already carries the override.
  const profile = getOpenCodeWorkerProfile();
  const providerMetadata = profile && configuredMetadata ? { ...configuredMetadata, profileId: profile.id } : configuredMetadata;
  const providerKey = providerKeyForMetadata(providerMetadata);
  // B-061: a rate-limit pause is recorded per provider/model; a slot request checks both keys.
  const modelPauseKey = modelPauseKeyForMetadata(providerMetadata);
  // B-131 / Q-014a: CODEX_OPENCODE_QUOTA_GROUPS holds an OpenCode provider too (a codex pause holds
  // openai/<model> when both are in one group), not only the external runners.
  const quotaGroupKeys = quotaGroupProviderKeys(providerMetadata || "");
  // The slot wait has its own budget. It used to come out of the run timeout, so a builder
  // that waited 25 of its 30 minutes was killed after 5 minutes of work as agent_timeout.
  const preSlotMs = Math.round(nowMs() - started);
  const slotWaitJobId = providerSlotWaitStorage.getStore()?.jobId || "";
  let providerLease;
  try {
    providerLease = await acquireProviderLease({ providerKey, pauseKeys: [...new Set([modelPauseKey, ...quotaGroupKeys].filter((key) => key && key !== providerKey))], timeoutMs: CONFIG.providerWaitMaxMs, maxWaitMs, signal, waitBudget });
  } catch (error) {
    if (restrictedRuntime) return failBeforeSpawn({ exitCode: "provider_capacity_unavailable", errorType: "provider_capacity_unavailable",
      stderr: "The worker could not acquire provider capacity." });
    throw error;
  } finally {
    if (slotWaitJobId) providerSlotWaitingJobs.delete(slotWaitJobId);
  }
  if (!providerLease.ok) {
    return failBeforeSpawn({
      exitCode: "provider_capacity_unavailable",
      errorType: providerLease.errorType,
      stderr: providerLease.error,
      extra: {
        agentNeverStarted: true,
        agentTimeoutSpentMs: 0,
        providerErrorType: providerLease.cooldownUntil ? providerLease.errorType : "",
        retryAfterMs: Number(providerLease.retryAfterMs || 0),
        providerCooldownUntil: providerLease.cooldownUntil || "",
        providerConcurrencyKey: providerKey,
        providerConcurrencyWaitMs: providerLease.waitedMs || 0,
        providerWaitInfo: providerLease.waitInfo ? { ...providerLease.waitInfo, waiting: false } : null,
        providerWaitBudget: { requestedMaxWaitMs: providerLease.requestedMaxWaitMs, effectiveMaxWaitMs: providerLease.effectiveMaxWaitMs, maxWaitMsClamped: providerLease.maxWaitMsClamped },
        providerSlotHolders: Number(providerLease.holders || 0),
        providerSlotCapacity: Number(providerLease.capacity || 0),
      },
    });
  }
  // The run budget starts once the slot is granted.
  const runStarted = nowMs();
  const stopProviderLeaseHeartbeat = startProviderLeaseHeartbeat(providerLease.lease);
  const providerExecutionSignal = combineAbortSignals([signal, stopProviderLeaseHeartbeat.signal]);
  const interruptedBeforeSpawn = error => failBeforeSpawn({
    exitCode: error?.code === "PROVIDER_CONCURRENCY_TIMEOUT" ? "provider_capacity_unavailable" : "agent_cancelled",
    errorType: error?.code === "PROVIDER_CONCURRENCY_TIMEOUT"
      ? maxWaitMs === undefined ? "provider_slot_wait_timeout" : "provider_slot_wait_limit_exceeded"
      : signal?.aborted ? "agent_cancelled" : stopProviderLeaseHeartbeat.signal?.reason?.errorType || "agent_cancelled",
    stderr: error?.message || "Cancelled before the agent started.",
    lease: providerLease.lease, stopHeartbeat: stopProviderLeaseHeartbeat,
  });
  if (signal?.aborted || providerExecutionSignal?.aborted) return interruptedBeforeSpawn(signal?.reason || providerExecutionSignal?.reason);
  const persistSupervisorAuthority = async (spawnIdentity) => {
    const outer = typeof onSpawn === "function" ? await onSpawn(spawnIdentity) : { ok: true };
    return {
      ok: outer?.ok !== false,
      deadlineAt: Math.min(
        Number(providerLease.lease.expiresAt || 0),
        Number(outer?.deadlineAt || Number.POSITIVE_INFINITY)
      ),
    };
  };
  const renewSupervisorAuthority = async () => {
    const providerRenewed = await stopProviderLeaseHeartbeat.pulse();
    if (!providerRenewed || providerRenewed.ok === false) return { ok: false };
    const outer = typeof onSupervisorHeartbeat === "function"
      ? await onSupervisorHeartbeat()
      : { ok: true, deadlineAt: Number.POSITIVE_INFINITY };
    return {
      ok: outer?.ok !== false,
      deadlineAt: Math.min(
        Number(providerLease.lease.expiresAt || 0),
        Number(providerRenewed?.deadlineAt || Number.POSITIVE_INFINITY),
        Number(outer?.deadlineAt || Number.POSITIVE_INFINITY)
      ),
    };
  };

  let remainingRunMs = timeoutMs - (nowMs() - runStarted);
  if (remainingRunMs <= 0) {
    return failBeforeSpawn({
      exitCode: 124,
      errorType: "agent_timeout",
      stderr: "The overall OpenCode attempt deadline expired while waiting for provider capacity.",
      lease: providerLease.lease,
      stopHeartbeat: stopProviderLeaseHeartbeat,
      extra: { timedOut: true },
    });
  }

  // A slot granted only after a long wait: repeat the uncached reads with the slot held, so the
  // launch never trusts an attestation older than the wait threshold (B-161).
  let finalAttestationMs = 0;
  if (Number(providerLease.waitedMs || 0) > revalidateAfterMs) {
    const finalAttestationStarted = nowMs();
    let finalAttestation;
    try {
      finalAttestation = await interruptProviderOperation(attestForSpawn, {
        signal: providerExecutionSignal || signal,
        deadlineAt: providerLease.waitDeadlineAt ?? Infinity,
      });
    } catch (error) {
      if (error?.code === "PROVIDER_CONCURRENCY_CANCELLED" || error?.code === "PROVIDER_CONCURRENCY_TIMEOUT") return interruptedBeforeSpawn(error);
      if (restrictedRuntime) return failBeforeSpawn({ exitCode: workerPolicyError, errorType: workerPolicyError,
        stderr: "The worker policy could not be rechecked. The worker was not started.",
        lease: providerLease.lease, stopHeartbeat: stopProviderLeaseHeartbeat });
      await stopProviderLeaseHeartbeat();
      await releaseProviderLease(providerLease.lease);
      throw error;
    }
    if (!finalAttestation.ok) {
      return failBeforeSpawn({ ...finalAttestation, lease: providerLease.lease, stopHeartbeat: stopProviderLeaseHeartbeat });
    }
    const finalProviderMetadata = profile && finalAttestation.metadata ? { ...finalAttestation.metadata, profileId: profile.id } : finalAttestation.metadata;
    const attestedProviderKey = providerKeyForMetadata(finalProviderMetadata);
    if (attestedProviderKey !== providerKey) {
      return failBeforeSpawn({
        exitCode: "agent_policy_rejected",
        errorType: "provider_lease_key_mismatch",
        stderr: `The final pre-spawn attestation resolved provider slot ${attestedProviderKey}, but the run holds a slot on ${providerKey}. No agent was spawned.`,
        lease: providerLease.lease,
        stopHeartbeat: stopProviderLeaseHeartbeat,
        extra: { providerConcurrencyKey: providerKey },
      });
    }
    configuredMetadata = finalAttestation.metadata;
    finalAttestationMs = Math.round(nowMs() - finalAttestationStarted);
    remainingRunMs = timeoutMs - (nowMs() - runStarted);
    if (remainingRunMs <= 0) {
      return failBeforeSpawn({
        exitCode: 124,
        errorType: "agent_timeout",
        stderr: "The overall OpenCode attempt deadline expired during the final plugin-integrity check.",
        lease: providerLease.lease,
        stopHeartbeat: stopProviderLeaseHeartbeat,
        extra: { timedOut: true },
      });
    }
  }

  let result;
  let isolatedRuntimeCleanup = { ok: true, error: "" };
  let containmentUnconfirmed = false;
  let providerQuarantine = null;
  const runIdleTimeoutMs = agentIdleTimeoutForModel(configuredMetadata);
  const spawnCalledWallMs = Date.now();
  if (signal?.aborted || providerExecutionSignal?.aborted) return interruptedBeforeSpawn(signal?.reason || providerExecutionSignal?.reason);
  const gateway = isolatedRuntime?.routeGateway;
  const createEventReader = createEventParseMemo();
  const budgetStartedAt = usageBudget ? nowMs() : 0;
  const budgetAttempt = usageBudget ? await startUsageBudgetAttempt(usageBudget, gateway.evidence(), createEventReader) : null;
  if (budgetAttempt?.ok === false) {
    const refusal = usageBudgetRefusalResult(budgetAttempt);
    return failBeforeSpawn({ exitCode: refusal.exitCode, errorType: refusal.errorType, stderr: refusal.stderr,
      lease: providerLease.lease, stopHeartbeat: stopProviderLeaseHeartbeat, extra: { usageBudget: refusal.usageBudget } });
  }
  let payloadTimeoutMs = remainingRunMs;
  if (budgetAttempt?.active) {
    payloadTimeoutMs -= nowMs() - budgetStartedAt;
    if (payloadTimeoutMs <= 0 || providerExecutionSignal?.aborted) {
      budgetAttempt.finish(null, gateway.evidence(), true);
      if (providerExecutionSignal?.aborted) return interruptedBeforeSpawn(providerExecutionSignal.reason);
      return failBeforeSpawn({ exitCode: "agent_timeout", errorType: "agent_timeout",
        stderr: "The OpenCode attempt deadline expired while reserving its usage budget.",
        lease: providerLease.lease, stopHeartbeat: stopProviderLeaseHeartbeat, extra: { timedOut: true } });
    }
    gateway.setUsageLimit(budgetAttempt.requestLimit);
  }
  let budgetOutcome = null;
  let modelEvents = "";
  const isolatedV2Reader = CONFIG.openCodeCliMajor === "2" && Boolean(isolatedRuntime?.routeGateway && readScope);
  try {
    result = await runSpawnCommand(
      OPENCODE_EXE,
      openCodeRunArgs(agent, isolatedRuntime?.workerMetadata || configuredMetadata, { forcePure }),
      isolatedRuntime?.workspace || workDir,
      payloadTimeoutMs,
      isolatedRuntime ? { ...isolatedRuntime.env, ...isolatedRuntime.authEnv } : buildOpenCodeEnv(),
      {
        stdinText,
        signal: budgetAttempt?.active ? combineAbortSignals([providerExecutionSignal, budgetAttempt.signal]) : providerExecutionSignal,
        stdoutLineWatch: budgetAttempt?.readLine,
        parseEvent: createEventReader(),
        terminateOnProviderError: true,
        onSpawn: persistSupervisorAuthority,
        beforeHeartbeat: renewSupervisorAuthority,
        // B-046: queue jobs show their last output; the idle watchdog is off unless configured.
        onActivity: slotWaitJobId ? (atMs) => noteAgentActivity(slotWaitJobId, atMs) : null,
        idleTimeoutMs: runIdleTimeoutMs,
        rateLimitWatch: CONFIG.rateLimitHits > 0 && configuredMetadata?.model ? {
          hits: CONFIG.rateLimitHits,
          provider: configuredMetadata.provider || "",
          model: configuredMetadata.model,
          agent,
          logPath: CONFIG.openCodeLogPath,
          scanMs: CONFIG.openCodeLogScanMs,
        } : null,
      }
    );
    containmentUnconfirmed = result?.processTreeUnconfirmed === true
      || result?.terminationErrorType === "process_tree_termination_unconfirmed";
    if (CONFIG.openCodeCliMajor === "2" && !containmentUnconfirmed && !result.stdoutTruncated) {
      modelEvents = v2ModelEvents(result.stdout, isolatedRuntime?.env || buildOpenCodeEnv(), spawnCalledWallMs,
        { isolated: isolatedV2Reader });
    }
  } finally {
    try { await gateway?.close(); }
    finally {
      if (budgetAttempt?.active) budgetOutcome = budgetAttempt.finish(result, gateway.evidence(), Boolean(result && !containmentUnconfirmed));
    }
    clearAgentActivity(slotWaitJobId);
    await stopProviderLeaseHeartbeat();
    if (containmentUnconfirmed) {
      result.containmentEvidence = await containmentRecord(result);
      providerQuarantine = await quarantineProviderLease(providerLease.lease, result.containmentEvidence);
      if (!providerQuarantine.ok) {
        logEvent("error", "provider.containment_quarantine_unconfirmed", { leaseId: providerLease.lease.id });
      }
    } else {
      await releaseProviderLease(providerLease.lease);
    }
    if (isolatedRuntime && !containmentUnconfirmed) {
      isolatedRuntimeCleanup = await wipeIsolatedOpenCodeRuntime(isolatedRuntime.root);
    }
  }
  if (!isolatedRuntimeCleanup.ok) {
    result = {
      ...result,
      stderr: `${String(result?.stderr || "")}\nIsolated OpenCode runtime cleanup failed: ${isolatedRuntimeCleanup.error}`.trim(),
      exitCode: "isolated_runtime_cleanup_failed",
    };
  }
  if (providerQuarantine && !providerQuarantine.ok) {
    result = {
      ...result,
      stderr: `${String(result?.stderr || "")}\nThe provider slot could not be quarantined for the unconfirmed process tree (${providerQuarantine.error || "no row written"}); another job may start on this provider while it still runs.`.trim(),
    };
  }

  const routeEvidence = isolatedRuntime?.routeGateway?.evidence();
  if (routeEvidence) logEvent(routeEvidence.blocked ? "warn" : "info", "provider.route_transport", routeEvidence);
  const openCodeFallbackDetected = detectsOpenCodeFallback(result.stderr);
  const inspection = await inspectOpenCodeEventStream(`${result.stdout}${modelEvents ? `\n${modelEvents}\n` : ""}`, result.stderr, {
    provider: isolatedRuntime?.workerMetadata?.provider || configuredMetadata?.provider, model: configuredMetadata?.model, agent, createEventReader,
  });
  const runPhaseTimings = {
    preSlotMs,
    providerWaitMs: providerLease.waitedMs || 0,
    preLeaseAttestationMs,
    finalAttestationMs,
    finalAttestationCached,
    spawnGateMs: Number(result?.childStartedAtMs) ? Math.max(0, Number(result.childStartedAtMs) - spawnCalledWallMs) : null,
    afterExitMs: Number(result?.childFinishedAtMs) ? Math.max(0, Date.now() - Number(result.childFinishedAtMs)) : null,
  };
  const runResult = {
    runPhaseTimings,
    supervisorProcessId: Number(result?.supervisorProcessId || 0),
    payloadProcessId: Number(result?.payloadProcessId || 0),
    stdout: redactLikelySecrets(inspection.finalText),
    stderr: summarizeStderr(result.stderr),
    exitCode: result.exitCode,
    durationMs: nowMs() - started,
    commandShape: commandShape(agent, configuredMetadata, { forcePure }),
    dryRun: false,
    timeoutMs,
    timedOut: isTimeoutResult(result),
    idleTimedOut: Boolean(result.idleTimedOut),
    idleTimeoutMs: result.idleTimedOut ? runIdleTimeoutMs : 0,
    cancelled: Boolean(result.cancelled),
    cancellationErrorType: result.cancellationErrorType || "",
    providerTerminated: Boolean(result.providerTerminated),
    treeTerminationConfirmed: result.treeTerminationConfirmed !== false,
    processTreeUnconfirmed: containmentUnconfirmed,
    containmentEvidence: result.containmentEvidence || "",
    containmentGuarantee: result.containmentGuarantee || "",
    terminationBestEffortSucceeded: result.terminationBestEffortSucceeded === true,
    terminationErrorType: result.terminationErrorType || "",
    openCodeFallbackDetected,
    openCodeApiErrorDetected: inspection.apiErrorDetected,
    providerErrorType: inspection.providerErrorType,
    recoveredTransientProviderError: inspection.recoveredTransientProviderError,
    providerWarningType: inspection.providerWarningType,
    providerRetryWarningCount: inspection.providerRetryWarningCount || 0,
    usage: inspection.usage,
    heavyToolCalls: inspection.heavyToolCalls || [],
    retryAfterMs: inspection.retryAfterMs || 0,
    assistantFinalResponseDetected: inspection.finalResponseDetected,
    assistantOutputStarted: inspection.assistantOutputStarted === true,
    assistantResponseTruncated: inspection.finalTextTruncated,
    toolOutcomes: inspection.toolOutcomes,
    parsedEventCount: inspection.parsedEvents,
    runnerSessionId: inspection.rootSessionId || "",
    invalidEventLineCount: inspection.invalidLines,
    malformedEventLines: inspection.malformedEventLines,
    streamIntegrity: inspection.streamIntegrity,
    permissionDeniedCount: inspection.permissionDeniedCount,
    runtimeModelConflict: inspection.runtimeModelConflict,
    modelEvidenceAmbiguous: inspection.modelEvidenceAmbiguous,
    runtimeModelIdentities: inspection.runtimeModelIdentities,
    requireRuntimeModelEvidence: isolatedV2Reader || CONFIG.requireRuntimeModelEvidence || metadataPolicyOptions.modelRequirement?.requireRuntimeEvidence === true,
    providerRoute: routeEvidence || null,
    ...(budgetOutcome?.report ? { usageBudget: budgetOutcome.report } : {}),
    rawOutputTruncated: Boolean(result.stdoutTruncated || result.stderrTruncated),
    rawStdoutChars: result.stdoutChars || 0,
    rawStderrChars: result.stderrChars || 0,
    rawStdoutSha256: result.stdoutSha256 || "",
    rawStderrSha256: result.stderrSha256 || "",
    configuredProvider: configuredMetadata?.provider || "",
    configuredModel: configuredMetadata?.model || "",
    configuredVariant: configuredMetadata?.variant || "",
    modelSelection: configuredMetadata?.modelSelection || "managed_profile",
    profileProvider: configuredMetadata?.profileProvider || configuredMetadata?.provider || "",
    profileModel: configuredMetadata?.profileModel || configuredMetadata?.model || "",
    profileVariant: configuredMetadata?.profileVariant ?? (configuredMetadata?.variant || ""),
    runtimeObservedProvider: routeEvidence?.accepted && inspection.runtimeObservedProvider === isolatedRuntime?.workerMetadata?.provider
      ? routeEvidence.provider : inspection.runtimeObservedProvider || "",
    runtimeObservedModel: inspection.runtimeObservedModel || "",
    modelFallbackAllowed: false,
    providerConcurrencyKey: providerKey,
    providerConcurrencyWaitMs: providerLease.waitedMs || 0,
    providerWaitInfo: providerLease.waitInfo ? { ...providerLease.waitInfo, waiting: false } : null,
    providerWaitBudget: { requestedMaxWaitMs: providerLease.requestedMaxWaitMs, effectiveMaxWaitMs: providerLease.effectiveMaxWaitMs, maxWaitMsClamped: providerLease.maxWaitMsClamped },
    providerQuarantine: providerQuarantine
      ? { ok: Boolean(providerQuarantine.ok), leaseId: providerQuarantine.leaseId || "", inserted: Boolean(providerQuarantine.inserted) }
      : null,
    spawnErrorCode: result.spawnErrorCode || "",
    childStartedAtMs: result.childStartedAtMs || 0,
    childFinishedAtMs: result.childFinishedAtMs || 0,
    childExecutionIntervals: result.childStartedAtMs && result.childFinishedAtMs
      ? [{ startedAtMs: result.childStartedAtMs, finishedAtMs: result.childFinishedAtMs }]
      : [],
  };
  const runtimeModelEvidencePresent = Boolean(runResult.runtimeObservedProvider && runResult.runtimeObservedModel)
    && (!isolatedV2Reader || Boolean(modelEvents));
  runResult.actualProvider = runtimeModelEvidencePresent ? runResult.runtimeObservedProvider : "not_runtime_emitted";
  runResult.actualModel = runtimeModelEvidencePresent ? runResult.runtimeObservedModel : "not_runtime_emitted";
  runResult.actualModelEvidence = runtimeModelEvidencePresent
    ? (modelEvents ? "opencode_v2_session_sqlite" : "authoritative_runtime_event")
    : isolatedV2Reader ? "unavailable_in_opencode_session_sqlite" : "unavailable_in_opencode_json_stream";
  runResult.modelAttested = runtimeModelEvidencePresent
    && !inspection.runtimeModelConflict && !inspection.modelEvidenceAmbiguous
    && runResult.runtimeObservedProvider === runResult.configuredProvider
    && runResult.runtimeObservedModel === runResult.configuredModel;
  runResult.exactCliModelPin = configuredMetadata?.provider && configuredMetadata?.model
    ? `${configuredMetadata.provider}/${configuredMetadata.model}`
    : "";
  const dependencyRequest = parseDependencyRequest(runResult.stdout);
  runResult.dependencyRequest = dependencyRequest.request;
  runResult.dependencyRequestError = dependencyRequest.error;
  // B-061: stopped by the rate-limit watcher. A cancellation or a containment failure still wins
  // (classifyResultError checks those first).
  applyRateLimitOutcome(runResult, result);
  runResult.errorType = classifyResultError(runResult);
  if (budgetOutcome?.failure && !signal?.aborted && !runResult.processTreeUnconfirmed) {
    runResult.errorType = budgetOutcome.failure.errorType;
    runResult.exitCode = budgetOutcome.failure.errorType;
    runResult.stderr = budgetOutcome.failure.error;
    runResult.cancelled = false;
    runResult.cancellationErrorType = "";
  } else if (!runResult.cancelled && !runResult.processTreeUnconfirmed && routeEvidence?.blocked) {
    runResult.errorType = routeEvidence.blocked;
    runResult.stderr = routeEvidence.blocked === "provider_route_redirect_blocked"
      ? "The approved HTTPS provider returned a redirect. Bridge did not follow it."
      : "Bridge blocked a request that did not match the approved provider/model route.";
  } else if (!runResult.errorType && routeEvidence && !routeEvidence.accepted) {
    runResult.errorType = "provider_route_not_observed";
  }
  if (!runResult.errorType && runtimeModelEvidencePresent && !runResult.modelAttested) {
    runResult.errorType = "opencode_model_mismatch";
  }
  if (["provider_rate_limited", "opencode_rate_limited"].includes(runResult.errorType)) {
    const pause = await recordRateLimitPause({
      pauseKey: modelPauseKey,
      reason: rateLimitPauseReason(runResult),
    });
    if (pause.recorded) runResult.providerCooldownUntil = new Date(pause.untilAt).toISOString();
    // B-131 / Q-014a: the providers that share this quota are paused until then too, as a runner's
    // rate limit pauses them (lib/external-runners.js).
    const groupKeys = pause.recorded ? quotaGroupKeys : [];
    for (const key of groupKeys) {
      await recordProviderCooldown({ providerKey: key, untilAt: Number(pause.untilAt), errorType: "provider_rate_limited", reason: `quota group of ${configuredMetadata?.provider || ""}: ${rateLimitPauseReason(runResult)}` });
    }
    runResult.rateLimitPause = pause.recorded ? { until: runResult.providerCooldownUntil, strikes: pause.strikes, pauseKey: modelPauseKey, reused: Boolean(pause.reused), ...(groupKeys.length ? { groupKeys } : {}) } : null;
    logEvent("warn", "provider.rate_limit_detected", {
      jobId: slotWaitJobId,
      agent,
      model: `${configuredMetadata?.provider || ""}/${configuredMetadata?.model || ""}`,
      errorType: "provider_rate_limited",
      hits: runResult.rateLimitHits,
      pausedUntil: runResult.providerCooldownUntil || "",
      summary: failureSummary(rateLimitPauseReason(runResult)),
    });
  }
  if (runResult.errorType === "opencode_quota_exhausted" && runResult.retryAfterMs > 0) {
    const cooldown = await recordProviderCooldown({
      providerKey,
      durationMs: runResult.retryAfterMs,
      errorType: runResult.errorType,
      reason: inspection.providerQuotaNotice ? `provider reported "Quota resets in ${inspection.providerQuotaNotice.resetText}"` : "provider reported a hard quota with a retry delay",
    });
    if (cooldown.recorded) runResult.providerCooldownUntil = new Date(cooldown.untilAt).toISOString();
    // B-131 / Q-014a: a hard quota of a provider in a quota group holds the group until the reset.
    for (const key of cooldown.recorded ? quotaGroupKeys.filter((item) => item !== providerKey) : []) {
      await recordProviderCooldown({ providerKey: key, untilAt: Number(cooldown.untilAt), errorType: runResult.errorType, reason: `quota group of ${configuredMetadata?.provider || ""}: provider quota exhausted` });
    }
  }
  return runResult;
}

function readOnlyResultRetryable(result, agent = "", agentMetadata = null) {
  if (!result || result.cancelled || result.rawOutputTruncated || result.assistantResponseTruncated
    || result.errorType?.startsWith("provider_route_") || result.errorType?.startsWith("usage_budget_")) {
    return false;
  }
  if (!isManagedReadOnlyAgent(agent) || !agentMetadata?.ok || agentMetadata.metadata?.canEdit || agentMetadata.metadata?.canDelegate || !agentMetadata.metadata?.externalDirectoryDenied) {
    return false;
  }
  if (["opencode_auth_error", "opencode_quota_exhausted", "opencode_billing_error", "opencode_model_error"].includes(result.providerErrorType || result.errorType || "")) {
    return false;
  }
  if ((result.toolOutcomes || []).length || result.invalidEventLineCount > 0 || result.assistantFinalResponseDetected) {
    return false;
  }
  return isTimeoutResult(result) || [
    "opencode_rate_limited",
    "opencode_transient_provider_error",
    "opencode_provider_unavailable",
    "opencode_transport_error",
  ].includes(result.providerErrorType || result.errorType || "");
}

function providerRouteFailure(error) {
  return { stdout: "", stderr: error.message, exitCode: error.errorType, errorType: error.errorType, agentNeverStarted: true };
}

function unsupportedProviderRoute() {
  return {
    stdout: "", stderr: "The configured provider route policy requires an OpenCode V1 reader, an OpenCode V2 reader with explicit scope.read, or a V1 managed writer in a Bridge worktree with allowedEdits.",
    exitCode: "provider_route_runner_unsupported", errorType: "provider_route_runner_unsupported", agentNeverStarted: true,
  };
}

async function runOpenCodeWithPolicy(agent, prompt, cwd, dryRun, lockPlan, requestedTimeoutMs = null, {
  signal = null,
  agentMetadata = null,
  onSpawn = null,
  onSupervisorHeartbeat = null,
  maxWaitMs,
  targetCwd = "",
  writerWorktree = "",
  writerWorktreePlanned = false,
  executionMode,
  usageBudgetJobId,
} = {}) {
  if (CONFIG.clientDisconnectSignal) signal = signal ? AbortSignal.any([signal, CONFIG.clientDisconnectSignal]) : CONFIG.clientDisconnectSignal;
  const timeoutMs = timeoutForAgent(agent, lockPlan, requestedTimeoutMs);
  const tagWorkerProfile = (result) => lockPlan?.runnerProfile ? { ...result, runnerProfile: lockPlan.runnerProfile } : result;
  // Q-012: a model requirement naming an enabled external runner (codex/, agy/) runs that CLI; no
  // read-only retries and no builder model fallback. Null whenever no runner is enabled.
  const externalRunner = externalRunnerSelection(lockPlan?.scopeContract?.modelRequirement || null, agent);
  if (lockPlan?.codexProfile !== undefined && (externalRunner?.runner !== "codex" || typeof runExternalCli !== "function")) {
    return {
      stdout: "", stderr: "The resolved job must run an enabled, allowlisted managed Codex model when codexProfile is set.",
      exitCode: "codex_profile_requires_codex", errorType: "codex_profile_requires_codex", agentNeverStarted: true,
    };
  }
  const scopedFiles = !lockPlan?.sanitizedWorkspace && lockPlan?.lockType === "read"
    ? lockPlan.scopeContract?.scope?.read || [] : [];
  const readScope = scopedFiles.length ? {
    files: scopedFiles,
    forbidden: file => isWithinAnyPath(file, [...(lockPlan.forbiddenEdits || []), ...lockPlan.scopeContract.scope.forbidden], cwd),
  } : null;
  const providerRoutePolicy = process.env.CODEX_OPENCODE_PROVIDER_ROUTES;
  const strictRoute = providerRoutePolicy !== undefined;
  const routedRepositoryReader = strictRoute && !readScope && lockPlan?.lockType === "read"
    && !lockPlan.sanitizedWorkspace && isManagedReadOnlyAgent(agent);
  const sanitizedRoot = lockPlan?.sanitizedWorkspace?.root;
  const routedSanitizedReader = strictRoute && lockPlan?.lockType === "read" && agent === MCP_SANITIZED_READER_AGENT
    && Boolean(sanitizedRoot && cwd && normalizePathForCompare(sanitizedRoot) === normalizePathForCompare(cwd));
  const separateWorktree = writerWorktree && cwd && targetCwd
    && normalizePathForCompare(writerWorktree) === normalizePathForCompare(cwd)
    && normalizePathForCompare(writerWorktree) !== normalizePathForCompare(targetCwd);
  const routedWriter = strictRoute && lockPlan?.lockType === "write" && lockPlan.allowedEdits?.length > 0
    && !lockPlan.sanitizedWorkspace && executionMode !== "light" && isManagedWriter(agent)
    && (separateWorktree || (dryRun && writerWorktreePlanned));
  const usageBudget = await resolveUsageBudget({
    jobId: usageBudgetJobId, cwd: targetCwd || cwd, job: lockPlan?.scopeContract?.usageBudget,
    openLockDb, closeDb, statePath: usageBudgetStatePath, dryRun,
  });
  if (usageBudget?.ok === false) return usageBudgetRefusalResult(usageBudget);
  if (usageBudget && (!strictRoute || externalRunner || CONFIG.openCodeCliMajor === "2"
    || (!readScope && !routedRepositoryReader && !routedWriter && !routedSanitizedReader))) {
    return usageBudgetRefusalResult({ errorType: "usage_budget_route_unsupported",
      error: "Usage budgets require a worker with an approved OpenCode V1 provider gateway." });
  }
  if (strictRoute && ((!readScope && !routedRepositoryReader && !routedWriter && !routedSanitizedReader)
    || externalRunner || lockPlan?.orchestratorMode === "contractor" || (CONFIG.openCodeCliMajor === "2" && !readScope))) {
    return unsupportedProviderRoute();
  }
  if (routedRepositoryReader && lockPlan.scopeContract?.scope?.forbidden?.length) {
    return providerRouteFailure({ errorType: "scope_read_requires_explicit_files",
      message: "A read job with forbidden paths must list the permitted files in scope.read." });
  }
  if ((routedRepositoryReader || routedSanitizedReader) && lockPlan.scopeContract?.requiredTools?.some(tool => !REPOSITORY_READ_TOOLS.includes(tool))) {
    return { stdout: "", stderr: "The provider route reader supports only read, glob and grep.",
      exitCode: "required_tools_unavailable", errorType: "required_tools_unavailable", agentNeverStarted: true };
  }
  if (readScope && (externalRunner || lockPlan?.orchestratorMode === "contractor"
    || lockPlan.scopeContract.requiredTools?.some(tool => tool !== "read"))) {
    return { stdout: "", stderr: "scope.read requires the attested OpenCode reader and its read tool.",
      exitCode: "scope_read_runner_unsupported", errorType: "scope_read_runner_unsupported", agentNeverStarted: true };
  }
  if (externalRunner && typeof runExternalCli === "function") {
    const result = await runExternalCli(externalRunner, { agent, prompt, cwd, targetCwd, dryRun, lockPlan, timeoutMs, maxWaitMs, signal, agentMetadata, onSpawn, onSupervisorHeartbeat });
    result.retryAttempt = 0;
    result.maxRetries = 0;
    logOpenCodeResult(agent, result, lockPlan);
    return tagWorkerProfile(result);
  }
  if (routedWriter && lockPlan.scopeContract?.requiredTools?.some(tool => !REPOSITORY_WRITE_TOOLS.includes(tool))) {
    return { stdout: "", stderr: "The provider route writer supports only read, glob, grep, edit and write.",
      exitCode: "required_tools_unavailable", errorType: "required_tools_unavailable", agentNeverStarted: true };
  }
  const forcePure = Boolean(lockPlan?.sanitizedWorkspace || readScope || routedRepositoryReader || routedWriter);
  const metadataPolicyOptions = {
    expectedAgent: agent,
    expectedMode: agentMetadata?.metadata?.mode || "",
    expectedMetadata: agentMetadata?.metadata || null,
    modelRequirement: lockPlan?.scopeContract?.modelRequirement || null,
    requiredTools: lockPlan?.scopeContract?.requiredTools || [],
    allowDelegation: lockPlan?.orchestratorMode === "contractor"
      && lockPlan?.contractorAuthorizationVerified
      && String(agent || "").toLowerCase() === MCP_CONTRACTOR_ORCHESTRATOR_AGENT.toLowerCase(),
  };

  const roleFallback = roleModelFallbackRequirement(agent);
  const fallbackRequirement = roleFallback ? allowlistedModelOverride(roleFallback, agent) : null;
  let automaticFallback = !strictRoute;
  if (strictRoute && fallbackRequirement && !routedSanitizedReader) {
    try {
      automaticFallback = parseProviderRoutes(providerRoutePolicy).some(route => route.automaticFallback
        && route.provider === fallbackRequirement.provider && route.model === fallbackRequirement.model);
    } catch { /* The primary attempt will report a malformed route policy. */ }
  }
  const fallbackEnabled = automaticFallback && executionMode !== "light" && !dryRun;
  const slotContext = providerSlotWaitStorage.getStore();
  const waitBudget = slotContext ? slotContext.waitBudget ||= {} : {};
  const runAttempt = attemptTimeoutMs => runBuilderModelFallback(agent, (modelRequirement, remainingMs) => runOpenCode(agent, prompt, cwd, dryRun, remainingMs, {
    signal,
    agentMetadata,
    metadataPolicyOptions: { ...metadataPolicyOptions, modelRequirement },
    forcePure,
    readScope,
    routedRepositoryReader,
    routedWriter,
    routedSanitizedReader,
    providerRoutePolicy,
    onSpawn,
    onSupervisorHeartbeat,
    maxWaitMs,
    waitBudget,
    usageBudget,
  }), {
    enabled: fallbackEnabled && lockPlan?.lockType !== "read" && process.env.CODEX_OPENCODE_BUILDER_MODEL_FALLBACK === "true",
    pauseRerouteEnabled: fallbackEnabled && process.env.CODEX_OPENCODE_BUILDER_MODEL_FALLBACK !== "false",
    modelRequirement: metadataPolicyOptions.modelRequirement,
    forcePure: (!strictRoute && forcePure) || Boolean(lockPlan?.sanitizedWorkspace) || lockPlan?.orchestratorMode === "contractor",
    timeoutMs: attemptTimeoutMs,
    signal,
    fallbackRequirement,
  });
  if (lockPlan?.lockType !== "read" || executionMode === "light") {
    const result = await runAttempt(timeoutMs);
    result.retryAttempt = 0;
    result.maxRetries = 0;
    logOpenCodeResult(agent, result, lockPlan);
    return tagWorkerProfile(result);
  }

  let lastResult = null;
  let attemptsMade = 0;
  const childExecutionIntervals = [];
  let usageTotal = null;
  let heavyToolCallsTotal = [];
  let providerRetryWarningTotal = 0;
  const policyStarted = nowMs();
  // The retry budget bounds retries; it must never shorten the first attempt below the
  // configured read-only timeout (an 8 min budget silently capped a 15 min reviewer).
  const retryBudgetMs = Math.max(CONFIG.readOnlyRetryMaxElapsedMs, Number(timeoutMs) || 0);
  for (let attempt = 0; attempt <= maxReadOnlyAgentRetries; attempt += 1) {
    const elapsedMs = nowMs() - policyStarted;
    const remainingBudgetMs = retryBudgetMs - elapsedMs;
    if (remainingBudgetMs <= 0) break;
    lastResult = await runAttempt(Math.min(timeoutMs, remainingBudgetMs));
    attemptsMade = attempt + 1;
    childExecutionIntervals.push(...(lastResult.childExecutionIntervals || []));
    lastResult.childExecutionIntervals = [...childExecutionIntervals];
    // Every attempt used provider tokens; the last attempt's result reports all of them.
    usageTotal = sumOpenCodeUsage(usageTotal, lastResult.usage);
    heavyToolCallsTotal = mergeHeavyToolCalls(heavyToolCallsTotal, lastResult.heavyToolCalls);
    providerRetryWarningTotal += lastResult.providerRetryWarningCount || 0;
    lastResult.usage = usageTotal;
    lastResult.heavyToolCalls = heavyToolCallsTotal;
    lastResult.providerRetryWarningCount = providerRetryWarningTotal;
    lastResult.retryAttempt = attempt;
    lastResult.maxRetries = maxReadOnlyAgentRetries;
    logOpenCodeResult(agent, lastResult, lockPlan);
    if (lastResult.modelFallbackAttempted || !readOnlyResultRetryable(lastResult, agent, agentMetadata) || attempt >= maxReadOnlyAgentRetries) {
      return tagWorkerProfile(lastResult);
    }
    const exponential = CONFIG.readOnlyRetryBaseDelayMs * (2 ** attempt);
    const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(exponential / 2)));
    const delayMs = Math.max(lastResult.retryAfterMs || 0, exponential + jitter);
    if (nowMs() - policyStarted + delayMs >= retryBudgetMs) {
      break;
    }
    try {
      await delayWithSignal(delayMs, signal);
    } catch {
      return tagWorkerProfile({ ...lastResult, cancelled: true, errorType: "agent_cancelled" });
    }
  }

  return tagWorkerProfile(readOnlyRetryBudgetExhaustedResult(lastResult, attemptsMade, maxReadOnlyAgentRetries));
}

// The loop above leaves early when the retry budget cannot fit another attempt. A single
// timed-out attempt was then reported as read_only_agent_unavailable "after 3 bounded
// attempts" with retryAttempt 0; report the attempts actually made, and keep agent_timeout
// when the last attempt timed out.
function readOnlyRetryBudgetExhaustedResult(lastResult, attemptsMade, maxRetries = maxReadOnlyAgentRetries) {
  const attempts = Math.max(1, Number(attemptsMade) || 0);
  const attemptText = `${attempts} bounded attempt${attempts === 1 ? "" : "s"}`;
  const timedOut = isTimeoutResult(lastResult);
  return {
    ...lastResult,
    readOnlyUnavailable: true,
    retryAttempt: attempts - 1,
    maxRetries,
    attemptsMade: attempts,
    errorType: lastResult?.idleTimedOut ? "agent_idle_timeout" : timedOut ? "agent_timeout" : "read_only_agent_unavailable",
    stderr: [
      lastResult?.stderr || "",
      timedOut
        ? `Read-only agent timed out; the retry budget left no room for another attempt after ${attemptText}.`
        : `Read-only agent remained unavailable after ${attemptText} and was marked unavailable.`,
    ].filter(Boolean).join("\n"),
  };
}

function logOpenCodeResult(agent, result, lockPlan = null) {
  const level = result?.errorType ? "warn" : "info";
  logEvent(level, "opencode.agent_result", {
    agent,
    command: result?.commandShape,
    durationMs: result?.durationMs ?? 0,
    lockMode: lockPlan?.lockMode || "unknown",
    lockType: lockPlan?.lockType || "unknown",
    retries: result?.retryAttempt ?? 0,
    maxRetries: result?.maxRetries ?? 0,
    exitCode: result?.exitCode ?? "not run",
    timedOut: Boolean(result?.timedOut),
    dryRun: Boolean(result?.dryRun),
    configuredProvider: result?.configuredProvider || "",
    configuredModel: result?.configuredModel || "",
    ...(result?.usageBudget ? { usageBudget: result.usageBudget } : {}),
    modelFallbackAttempted: Boolean(result?.modelFallbackAttempted),
    modelFallbackStarted: Boolean(result?.modelFallbackStarted),
    modelFallbackUnavailableReason: result?.modelFallbackUnavailableReason || "",
    modelFallbackUsed: Boolean(result?.modelFallbackUsed),
    modelFallbackReason: result?.modelFallbackReason || "",
    modelFallbackFrom: result?.modelFallbackFrom || "",
    modelFallbackTo: result?.modelFallbackTo || "",
  });
}
  return { runOpenCode, readOnlyResultRetryable, runOpenCodeWithPolicy, readOnlyRetryBudgetExhaustedResult, logOpenCodeResult };
}
