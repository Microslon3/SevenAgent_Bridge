// Parity between lib/queue/retry.js and the native queue retry core.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createQueueRetryNative } from "../lib/queue-retry-native.js";
import {
  autoIntegrationRetryDelayMs,
  queueRetryDecisionPending,
  requeueIdempotencyKey,
  retryPolicyModelLabel,
} from "../lib/queue.js";
import { retryFixture } from "./helpers/queue-retry-fixture.js";

const suffix = process.platform === "win32" ? ".exe" : "";
const rustCore = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + suffix, import.meta.url));

const request = value => {
  const result = spawnSync(rustCore, ["--queue-retry-v1"], {
    input: JSON.stringify(value), encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};
const normalize = value => JSON.parse(JSON.stringify(value));

test("retry policy validation agrees with jobRetryPolicy", () => {
  const models = ["demo/review@low", "demo/other", "codex/sol"];
  const fixture = retryFixture({ models });
  try {
    const corpus = [
      {},
      { models: ["demo/review@low"], maxAttempts: 3 },
      { models: ["demo/review@low", "demo/other"] },
      { maxAttempts: 1 },
      { models: [] },
      { models: ["bad"] },
      { models: ["demo/review@"] },
      { models: ["demo/review"], maxAttempts: 11 },
      { models: ["demo/review"], maxAttempts: 1.5 },
      { models: ["missing/model"] },
      { agent: "fixture-sanitized-reader", models: ["demo/review@low"] },
    ];
    for (const job of corpus) {
      const expected = normalize(fixture.runtime.jobRetryPolicy(job));
      const actual = request({ operation: "validatePolicy", job, allowlist: models, sanitizedReaderAgent: "fixture-sanitized-reader" });
      assert.equal(actual.ok, expected.ok, JSON.stringify(job));
      if (expected.ok) assert.deepEqual(actual.policy, expected.policy, JSON.stringify(job));
      else assert.equal(actual.errorType, expected.errorType, JSON.stringify(job));
    }
  } finally { fixture.close(); }
});

test("retry policy application agrees with applyRetryPolicyToJob", () => {
  const models = ["demo/review@low", "demo/other", "codex/sol"];
  const fixture = retryFixture({ models });
  try {
    const corpus = [
      [{ models: ["demo/review@low"] }, "", "sqlite", true],
      [{ models: ["demo/review@low", "demo/other"], write: true }, "", "sqlite", true],
      [{ models: ["demo/review@low"], scopeContract: { modelRequirement: { provider: "demo", model: "review", variant: "low" } } }, "", "sqlite", false],
      [{ models: ["demo/review@low"] }, "parent", "sqlite", false],
      [{ models: ["demo/review@low"], sanitizedWorkspace: { root: "x" } }, "", "sqlite", false],
      [{ models: ["demo/review@low"], orchestratorMode: "contractor" }, "", "sqlite", false],
      [{ models: ["demo/review@low"], codexProfile: "p" }, "", "sqlite", false],
      [{ models: ["demo/review@low", "codex/sol"], runnerProfile: "p" }, "", "sqlite", false],
      [{ models: ["demo/review@low"], scopeContract: { modelRequirement: { provider: "demo", model: "other" } } }, "", "sqlite", false],
    ];
    for (const [job, parentJobId, queueMode, hasWriteIntent] of corpus) {
      const expected = normalize(fixture.runtime.applyRetryPolicyToJob(structuredClone(job), parentJobId));
      const actual = request({
        operation: "applyPolicy", job, parentJobId, queueMode,
        hasWriteIntent: job.write === true,
        allowlist: models, sanitizedReaderAgent: "fixture-sanitized-reader",
      });
      assert.equal(actual.ok, expected.ok, JSON.stringify(job));
      if (expected.ok) assert.deepEqual(actual.job, expected.job, JSON.stringify(job));
      else assert.equal(actual.errorType, expected.errorType, JSON.stringify(job));
    }
  } finally { fixture.close(); }
});

test("backoff, requeue keys, labels and pending decisions agree", () => {
  for (let round = 0; round <= 12; round += 1) {
    assert.equal(request({ operation: "autoIntegrationDelay", round }).delayMs,
      autoIntegrationRetryDelayMs(round), `round ${round}`);
  }
  for (const [count, poll] of [[1, 100], [3, 100], [10, 250], [30, 1000]]) {
    assert.equal(request({ operation: "blockedBackoff", count, pollMs: poll }).delayMs,
      Math.min(60000, Math.max(1, poll) * 2 ** Math.min(count - 1, 16)));
  }
  for (const [infra, now] of [[0, 1000], [2, 1000], [3, 1000]]) {
    assert.equal(request({ operation: "infraRetryAt", infraRetries: infra, nowMs: now }).atMs,
      now + 45_000 * 2 ** infra);
  }
  const keys = [
    [{ idempotencyKey: "a", jobId: "b" }, 1],
    [{ idempotencyKey: "a:requeue:1", requeuedFrom: "b", requeueSequence: 1 }, 2],
    [{ jobId: "x" }, 1],
    [{ idempotencyKey: "x".repeat(190), jobId: "b" }, 7],
  ];
  for (const [original, sequence] of keys) {
    assert.equal(request({ operation: "requeueKey", original, sequence }).key,
      requeueIdempotencyKey(original, sequence));
  }
  for (const summary of [
    { configuredProvider: "demo", configuredModel: "review" },
    { scopeContract: { modelRequirement: { provider: "demo", model: "review" } } },
    {},
  ]) {
    assert.equal(request({ operation: "modelLabel", summary }).label, retryPolicyModelLabel(summary));
  }
  for (const [record, hasRequest] of [
    [{ status: "failed", request: { models: ["a"] } }, true],
    [{ status: "interrupted", retryAttempt: 1 }, true],
    [{ status: "failed", requeuedAs: "x", request: { models: ["a"] } }, true],
    [{ status: "failed" }, false],
    [{ status: "running" }, true],
  ]) {
    assert.equal(request({ operation: "decisionPending", record, hasRequest }).pending,
      queueRetryDecisionPending(record, hasRequest));
  }
});

test("pause-aware model choice and scheduler delay agree", async () => {
  const now = Date.now();
  const pauses = new Map([["demo", now + 60_000], ["demo/review", now + 5_000], ["other", now + 10_000]]);
  const fixture = retryFixture({ models: ["demo/review", "other/model"], pauses });
  try {
    const policy = { models: [
      { provider: "demo", model: "review", variant: "", spec: "demo/review" },
      { provider: "other", model: "model", variant: "", spec: "other/model" },
    ], maxAttempts: 4 };
    const adapter = createQueueRetryNative({ runNativeCore: async (_operation, input) => request(JSON.parse(input)) });
    const deps = {
      activeProviderPauses: async () => pauses,
      providerKeyForMetadata: ({ provider }) => provider,
      modelPauseKeyForMetadata: ({ provider, model }) => `${provider}/${model}`,
      quotaGroupProviderKeys: () => [],
      queueBlockedPollMs: 250,
    };
    for (const attempt of [0, 1, 2]) {
      const expected = await fixture.runtime.chooseRetryModel(policy, attempt, { configuredProvider: "demo", configuredModel: "review" });
      const actual = await adapter.chooseRetryModel(policy, attempt, { configuredProvider: "demo", configuredModel: "review" }, deps);
      assert.deepEqual(actual, expected, `attempt ${attempt}`);
    }
    const free = new Map([["demo", now - 1]]);
    const freeFixture = retryFixture({ models: ["demo/review", "other/model"], pauses: free });
    try {
      assert.deepEqual(await adapter.chooseRetryModel(policy, 0, {}, { ...deps, activeProviderPauses: async () => free }),
        await freeFixture.runtime.chooseRetryModel(policy, 0, {}));
    } finally { freeFixture.close(); }
    assert.equal(await adapter.pausedUntil(["a", "b"], new Map([["a", 5], ["b", 9]])), 9);
  } finally { fixture.close(); }
});

test("scheduler delay matches the queue formula", () => {
  const now = 1_000;
  const cases = [
    [[], false, true, 0, null],
    [[{ status: "pending" }], true, true, 250, 0],
    [[{ status: "planned" }], true, false, 250, 250],
    [[{ status: "blocked", queueBlockedRetryAt: 1_100 }, { status: "blocked", queueBlockedRetryAt: 1_600 }], true, false, 250, 250],
    [[{ status: "blocked", queueBlockedRetryAt: 3_000 }], true, false, 250, 2_000],
    [[{ status: "completed" }], true, true, 250, null],
  ];
  for (const [records, hasCapacity, progressed, poll, expected] of cases) {
    assert.deepEqual(request({
      operation: "nextScheduleDelay", records, hasCapacity, progressed, nowMs: now, pollMs: poll,
    }), { ok: true, delayMs: expected });
  }
});

test("native adapter falls back when the core is unavailable", async () => {
  const adapter = createQueueRetryNative({ runNativeCore: async () => null });
  assert.equal(await adapter.validateJobRetryPolicy({}, { allowlist: [] }), undefined);
  assert.equal(await adapter.autoIntegrationRetryDelayMs(1), undefined);
});
