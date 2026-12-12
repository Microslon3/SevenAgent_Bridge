import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createUsageBudgetLedger, resolveUsageBudget, startUsageBudgetAttempt, usageBudgetJobKey, usageBudgetSchema, usageStep } from "../lib/usage-budget.js";
import { createEventParseMemo } from "../lib/opencode-run.js";
import { retryFixture } from "./helpers/queue-retry-fixture.js";
import { bindProviderRoutePolicy, ROUTE_ADAPTER } from "../lib/provider-route.js";

const route = { provider: "fixture", model: "primary" };
const day = "2026-12-04";
const meter = (id, input, output, cost) => usageStep(JSON.stringify({ type: "step_finish", sessionID: "ses_fixture", part: {
  id, tokens: { input, output, reasoning: 1, cache: { read: 2, write: 0 } }, cost,
} }));

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-usage-budget-"));
  const file = path.join(root, "ledger.sqlite");
  const db = new DatabaseSync(file);
  const second = new DatabaseSync(file);
  t.after(async () => { second.close(); db.close(); await rm(root, { force: true, recursive: true }); });
  return { db, second, file, ledger: createUsageBudgetLedger(db), peer: createUsageBudgetLedger(second) };
}

test("the usage budget requires explicit USD and preserves optional reservation dimensions", () => {
  assert.equal(usageBudgetSchema.safeParse({ limits: {} }).success, false);
  assert.equal(usageBudgetSchema.safeParse({ limits: { costMicros: 10 } }).success, false);
  assert.deepEqual(usageBudgetSchema.parse({ currency: "USD", limits: { costMicros: 10, attempts: 2 }, reserve: { costMicros: 3 } }),
    { currency: "USD", limits: { costMicros: 10, attempts: 2 }, reserve: { costMicros: 3 } });
});

test("failed attempts, fallback and restart share one job budget and deduplicate events", async t => {
  const { ledger, peer } = await fixture(t);
  const job = { currency: "USD", limits: { totalTokens: 100, attempts: 2, costMicros: 1_000 } };
  const rate = { version: "fixture-2026-12", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 2_000_000 };
  const first = ledger.reserve({ jobId: "logical", job, day, route, rate });
  assert.equal(first.ok, true);
  const finish = meter("prt_one", 10, 4, 0.000035);
  assert.equal(ledger.observe(first.attemptId, finish).ok, true);
  assert.equal(peer.observe(first.attemptId, finish).duplicate, true);
  assert.equal(peer.reserve({ jobId: "logical", job, day, route, rate }).errorType, "usage_budget_in_flight");
  const failed = peer.settle(first.attemptId, { sent: 1, accepted: 1, confirmed: true });
  assert.equal(failed.spent.totalTokens, 17);
  assert.equal(failed.spent.costMicros, 35);
  assert.equal(peer.settle(first.attemptId, { sent: 1, accepted: 1, confirmed: true }).spent.costMicros, 35);
  const fallback = peer.reserve({ jobId: "logical", job, day, route: { ...route, model: "fallback" }, rate });
  assert.equal(fallback.grant.totalTokens, 83);
  assert.equal(peer.observe(fallback.attemptId, meter("prt_one", 3, 2, 0)).ok, true);
  const done = ledger.settle(fallback.attemptId, { sent: 1, accepted: 1, confirmed: true });
  assert.equal(done.spent.totalTokens, 25);
  assert.equal(done.spent.costMicros, 46);
  assert.equal(done.reportedCostMicros, 35);
  assert.equal(done.estimatedCostMicros, 11);
  assert.equal(done.attempts, 2);
  assert.equal(ledger.reserve({ jobId: "logical", job, day, route, rate }).errorType, "usage_budget_exhausted");
});

test("the project ledger reserves across clients and refunds a proven unstarted request", async t => {
  const { ledger, peer } = await fixture(t);
  ledger.configureProject({ limits: { totalTokens: 20 } }, day);
  assert.equal(peer.project(day).limits.totalTokens, 20);
  const one = ledger.reserve({ jobId: "one", day, route });
  assert.equal(one.grant.totalTokens, 20);
  assert.equal(peer.reserve({ jobId: "two", day, route }).errorType, "usage_budget_exhausted");
  assert.equal(peer.settle(one.attemptId, { sent: 0, accepted: 0, confirmed: true }).attempts, 0);
  const two = peer.reserve({ jobId: "two", day, route });
  assert.equal(two.ok, true);
  assert.equal(peer.observe(two.attemptId, meter("prt_big", 20, 2, 0)).errorType, "usage_budget_exhausted");
  peer.settle(two.attemptId, { sent: 1, accepted: 1, confirmed: true });
  assert.equal(ledger.reserve({ jobId: "three", day, route }).errorType, "usage_budget_exhausted");
  assert.equal(ledger.reserve({ jobId: "three", day: "2026-12-05", route }).ok, true);
});

test("another client inherits the recorded project policy and refuses an unreadable ledger", async t => {
  const { file, ledger } = await fixture(t);
  ledger.configureProject({ limits: { inputTokens: 10 } });
  const request = { cwd: path.dirname(file), jobId: "peer", project: undefined, statePath: () => file,
    openLockDb: async () => new DatabaseSync(file), closeDb: db => db.close() };
  assert.equal((await resolveUsageBudget(request)).ok, true);
  assert.equal((await resolveUsageBudget({ ...request, openLockDb: async () => { throw new Error("fixture storage unavailable"); } })).errorType,
    "usage_budget_unavailable");
});

test("two Node clients concurrently reserve from the same project database", async t => {
  const { file, ledger } = await fixture(t);
  ledger.configureProject({ limits: { outputTokens: 10 } }, day);
  const moduleUrl = new URL("../lib/usage-budget.js", import.meta.url).href;
  const code = `import { DatabaseSync } from 'node:sqlite';
import { createUsageBudgetLedger } from ${JSON.stringify(moduleUrl)};
const [file, jobId, day] = process.argv.slice(1);
const db = new DatabaseSync(file);
db.exec('PRAGMA busy_timeout = 5000');
process.stdin.resume();
await new Promise(resolve => process.stdin.once('end', resolve));
const ledger = createUsageBudgetLedger(db);
console.log(JSON.stringify(ledger.reserve({ jobId, day, route: { provider: 'fixture', model: 'review' } })));
db.close();`;
  const clients = ["first", "second"].map(jobId => spawn(process.execPath,
    ["--input-type=module", "-e", code, file, jobId, day], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true }));
  const completed = clients.map(child => new Promise((resolve, reject) => {
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(`Budget fixture exited ${code}.`)));
  }));
  for (const client of clients) client.stdin.end();
  const outcomes = await Promise.all(completed);
  assert.equal(outcomes.filter(item => item.ok).length, 1);
  assert.equal(outcomes.find(item => !item.ok).errorType, "usage_budget_exhausted");
});

test("unpriced, incomplete and unavailable ledger evidence fails closed", async t => {
  const { ledger, peer, db } = await fixture(t);
  const priced = { currency: "USD", limits: { costMicros: 500 } };
  assert.equal(ledger.reserve({ jobId: "unpriced", job: priced, day, route }).errorType, "usage_budget_price_unknown");
  const job = { limits: { totalTokens: 20 } };
  const active = ledger.reserve({ jobId: "job", job, day, route });
  const report = ledger.settle(active.attemptId, { sent: 1, accepted: 0, confirmed: true });
  assert.equal(report.uncertainAttempts, 1);
  assert.equal(report.held.totalTokens, 20);
  assert.equal(peer.reserve({ jobId: "job", job, day, route }).errorType, "usage_budget_exhausted");
  db.exec("DROP TABLE usage_budget_events");
  assert.throws(() => createUsageBudgetLedger(db), /Incomplete usage budget ledger/);
  const next = peer.reserve({ jobId: "other", job, day, route });
  assert.equal(next.ok, true);
  assert.equal(peer.observe(next.attemptId, meter("prt_broken", 1, 1, 0)).errorType, "usage_budget_unavailable");
});

test("queue replay preserves both the encrypted budget contract and its logical job ID", async t => {
  const usageBudget = { limits: { totalTokens: 25, attempts: 2 } };
  const key = "CODEX_OPENCODE_PROVIDER_ROUTES";
  const previous = process.env[key];
  const approved = { provider: "fixture", model: "primary", origin: "https://approved.example", adapter: ROUTE_ADAPTER };
  process.env[key] = JSON.stringify([approved]);
  const fingerprint = bindProviderRoutePolicy(process.env[key]);
  const storedRequest = { scopeContract: { usageBudget }, internalProviderRoutePolicySha256: fingerprint };
  const original = retryFixture({ storedRequest });
  const successor = retryFixture({ summary: { usageBudgetJobId: "root-logical-job" }, storedRequest });
  const other = retryFixture({ storedRequest });
  t.after(() => { original.close(); successor.close(); other.close();
    if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
  });
  for (const [fixture, expected] of [[original, "old"], [successor, "root-logical-job"]]) {
    const outcome = await fixture.runtime.requeueQueueJob({ cwd: "root", jobId: "old" });
    assert.equal(outcome.ok, true, outcome.error);
    assert.equal(outcome.record.usageBudgetJobId, expected);
    assert.deepEqual(fixture.observed.enqueueCalls[0].job.scopeContract.usageBudget, usageBudget);
    assert.equal(fixture.observed.enqueueCalls[0].job.internalProviderRoutePolicySha256, fingerprint);
  }
  process.env[key] = JSON.stringify([{ ...approved, origin: "https://changed.example" }]);
  const changed = await other.runtime.requeueQueueJob({ cwd: "root", jobId: "old" });
  assert.equal(changed.errorType, "provider_route_policy_changed");
  assert.equal(other.observed.enqueueCalls.length, 0);
});

test("queue delivery with the same idempotency key cannot reset an exhausted logical budget", async t => {
  const { file, ledger, peer } = await fixture(t);
  const key = "fixture-private-idempotency-key";
  const budgetId = usageBudgetJobKey(key);
  assert.ok(!budgetId.includes(key));
  const job = { limits: { attempts: 1 } };
  const first = ledger.reserve({ jobId: budgetId, job, day, route });
  assert.equal(first.ok, true);
  ledger.observe(first.attemptId, meter("prt_first", 1, 1, 0));
  ledger.settle(first.attemptId, { sent: 1, accepted: 1, confirmed: true });
  assert.equal(peer.reserve({ jobId: usageBudgetJobKey(key), job, day, route }).errorType, "usage_budget_exhausted");
  const withoutBudget = await resolveUsageBudget({ cwd: path.dirname(file), jobId: budgetId, project: undefined,
    statePath: () => file, openLockDb: async () => new DatabaseSync(file), closeDb: db => db.close() });
  assert.equal(withoutBudget?.errorType, "usage_budget_policy_changed");
});

test("usageStep accepts the memoized event parser for repeated step lines", () => {
  const line = JSON.stringify({ type: "step_finish", sessionID: "ses_fixture", part: {
    id: "prt_memo", tokens: { input: 10, output: 4, reasoning: 1, cache: { read: 2, write: 0 } }, cost: 0.000035,
  } });
  const reader = createEventParseMemo();
  const cached = reader()(line);
  const parseEvent = reader();

  const calls = [];
  const parsed = usageStep(line, input => {
    const event = parseEvent(input);
    calls.push(event);
    return event;
  });
  assert.deepEqual(parsed, meter("prt_memo", 10, 4, 0.000035));
  assert.equal(calls[0], cached);
  assert.deepEqual(usageStep(line, reader()), parsed);
});

test("live and replayed usage reconcile an unterminated tail and retain a truncated reservation", async t => {
  const { file } = await fixture(t);
  const step = id => JSON.stringify({ type: "step_finish", sessionID: "root", part: {
    id, tokens: { input: 3, output: 2 },
  } });
  for (const stdoutTruncated of [false, true]) {
    const reader = createEventParseMemo();
    const attempt = await startUsageBudgetAttempt({
      jobId: "replay-" + stdoutTruncated, job: { limits: { totalTokens: 100 } }, settings: {},
      openLockDb: () => new DatabaseSync(file), closeDb: db => db.close(),
    }, route, reader);
    assert.equal(attempt.active, true);
    attempt.readLine(step("one"));
    const stdout = step("one") + "\r\n" + step("two");
    const { report, failure } = attempt.finish({ stdout, stdoutTruncated }, { ...route, sent: 2, accepted: 2 }, true);
    assert.equal(failure, null);
    assert.equal(report.spent.totalCount, 10);
    assert.equal(report.held.totalCount, stdoutTruncated ? 90 : 0);
  }
});
