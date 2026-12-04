import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { summarize, compareReports, treeMetrics, parseIntegrationTiming } from "../bin/benchmarks/metrics.js";

test("latency summaries keep expected refusals and cancellations out of successful samples", () => {
  const samples = [
    { scenario: "read", stage: "first", outcome: "completed", matched: true, elapsedMs: 99 },
    { scenario: "read", stage: "warm", outcome: "completed", matched: true, elapsedMs: 10 },
    { scenario: "read", stage: "warm", outcome: "completed", matched: true, elapsedMs: 20 },
    { scenario: "read", stage: "warm", outcome: "error", matched: false, elapsedMs: 1 },
    { scenario: "cancel", stage: "warm", outcome: "cancelled", matched: true, elapsedMs: 2 },
    { scenario: "refusal", stage: "warm", outcome: "refused", matched: true, elapsedMs: 1 },
  ];
  assert.deepEqual(summarize(samples).map(({ scenario, stage, outcome, samples, p50Ms, p95Ms, mismatches }) =>
    [scenario, stage, outcome, samples, p50Ms, p95Ms, mismatches]), [
    ["read", "first", "completed", 1, 99, 99, 0],
    ["read", "warm", "completed", 2, 10, 20, 0],
    ["read", "warm", "error", 1, 1, 1, 1],
    ["cancel", "warm", "cancelled", 1, 2, 2, 0],
    ["refusal", "warm", "refused", 1, 1, 1, 0],
  ]);
});

test("comparison requires equivalent cases, fixtures and verified outputs before reporting speedup", () => {
  const sample = { stage: "warm", scenario: "read", outcome: "completed", matched: true, evidence: { digest: "aaa" }, elapsedMs: 20 };
  const base = { version: 1, settings: { seed: 33 }, environment: { platform: "linux", arch: "x64", node: "22", git: "2.45" },
    runs: [{ mode: "node", samples: [sample] }] };
  const candidate = { ...base, runs: [{ mode: "node", samples: [{ ...sample, elapsedMs: 15 }] }] };
  assert.equal(compareReports(base, candidate).comparisons[0].p50ChangePercent, -25);
  assert.throws(() => compareReports(base, { ...candidate, settings: { seed: 34 } }), /fixture/i);
  assert.throws(() => compareReports(base, { ...candidate, runs: [] }), /mode/i);
  for (const change of [{ evidence: { digest: "bbb" } }, { matched: false }, { outcome: "cancelled" }]) {
    assert.throws(() => compareReports(base, { ...candidate, runs: [{ mode: "node", samples: [{ ...sample, ...change }] }] }), /equivalent/i);
  }
});

test("a sampled extra child increases both the process count and summed RSS", () => {
  const rows = [
    { pid: 1, ppid: 0, rssBytes: 200 },
    { pid: 2, ppid: 1, rssBytes: 100 },
    { pid: 3, ppid: 2, rssBytes: 80 },
    { pid: 8, ppid: 0, rssBytes: 1000 },
  ];
  assert.deepEqual(treeMetrics(rows, 1), { processes: 3, descendants: 2, rssBytes: 380 });
  assert.deepEqual(treeMetrics(rows.filter(row => row.pid !== 3), 1), { processes: 2, descendants: 1, rssBytes: 300 });
  assert.equal(treeMetrics(rows, 9), null);
});

test("integration timing retains Bridge phase duration and operation counts without descriptions", () => {
  const parsed = parseIntegrationTiming("Other detail\nIntegration timing: total 19 ms\n"
    + "  patchCollect: 11 ms over 2 call(s) (git patch)\n  validation: 3 ms over 1 call(s) (validation command)");
  assert.deepEqual(parsed, { totalMs: 19, phases: { patchCollect: { ms: 11, calls: 2 }, validation: { ms: 3, calls: 1 } } });
});

if (process.env.BRIDGE_BENCH_TEST_REPORT) test("the published paired report covers every workload and contains only fixture evidence", async () => {
  const raw = await readFile(process.env.BRIDGE_BENCH_TEST_REPORT, "utf8");
  assert.doesNotMatch(raw, /BENCH_(?:RESULT|CONFIDENTIAL|read|scoped|write)|(?:[A-Z]:\\\\|\/tmp\/|\/var\/folders\/|\/private\/var\/|file:\/\/)/i);
  const report = JSON.parse(raw);
  assert.equal(report.version, 1);
  assert.equal(report.equivalent, true);
  assert.deepEqual(report.runs.map(run => run.mode), ["node", "rust"]);
  assert.equal(report.runs[0].native.stdio, false);
  assert.equal(report.runs[0].native.coreSha256, null);
  assert.equal(report.runs[1].native.stdio, true);
  assert.match(report.runs[1].native.coreSha256, /^[0-9a-f]{64}$/);
  if (process.platform === "win32") assert.match(report.runs[1].native.windowsGuardSha256, /^[0-9a-f]{64}$/);
  for (const run of report.runs) {
    assert.ok(run.samples.every(sample => sample.matched && Number.isFinite(sample.elapsedMs)));
    assert.equal(run.samples.filter(sample => sample.stage === "cold").length, report.settings.cold);
    for (const scenario of report.settings.scenarios) {
      const measured = run.samples.filter(sample => sample.scenario === scenario && sample.stage === "warm");
      assert.equal(measured.length, report.settings.samples, scenario);
      assert.equal(run.samples.filter(sample => sample.scenario === scenario && sample.stage === "warmup").length, report.settings.warmup, scenario);
      for (const sample of measured) {
        if (scenario === "cancel") assert.equal(sample.outcome, "cancelled");
        if (scenario === "refusal") {
          assert.equal(sample.outcome, "refused");
          assert.equal(sample.workerLaunches, 0);
        }
        if (scenario === "queue") assert.ok(sample.queueWaitMs > 0);
        if (scenario === "slot") assert.ok(sample.providerWaitMs > 0);
        if (scenario === "stream") assert.equal(sample.evidence.outputs[0].eventCount, report.settings.events);
        if (scenario === "write") {
          assert.ok(sample.integrationPreviewMs > 0 && sample.integrationApplyMs > 0);
          assert.match(sample.evidence.patchSha256, /^[0-9a-f]{64}$/);
          for (const timing of [sample.previewTiming, sample.applyTiming]) {
            assert.ok(timing.totalMs > 0);
            assert.ok(Object.values(timing.phases).some(phase => phase.calls > 0));
          }
        }
      }
    }
  }
});
