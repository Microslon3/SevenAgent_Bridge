import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import { digest, parseIntegrationTiming } from "./metrics.js";
import { observeTree } from "./tree.js";

const terminal = new Set(["completed", "failed", "cancelled", "interrupted", "not_resumable"]);
const fieldsForTiming = /^(?:Timing(?: ms)?:|Phases:|\s+openCodeRun split:|\s+[A-Za-z]+\s*=)/i;
const rounded = value => Math.round(value * 1000) / 1000;
const textOf = result => result.content?.map(item => item.text || "").join("\n") || "";

async function until(read, accept, limit = 35000) {
  const end = performance.now() + limit;
  do {
    const value = await read();
    if (accept(value)) return value;
    await delay(50);
  } while (performance.now() < end);
  throw new Error("Fixture operation did not settle.");
}

function parseTimings(text) {
  const numbers = {};
  for (const line of text.split(/\r?\n/).filter(line => fieldsForTiming.test(line))) {
    for (const [, key, value] of line.matchAll(/([A-Za-z][A-Za-z0-9_-]*)=(\d+(?:\.\d+)?)/g)) numbers[key] = Number(value);
  }
  return numbers;
}

function safeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function readPhaseTimings(timings) {
  if (!timings) return {};
  const time = {};
  for (const key of ["totalMs", "beforeAgentMs", "agentProcessMs", "afterAgentMs"]) {
    if (safeNumber(timings[key]) !== null) time[key] = timings[key];
  }
  for (const [key, value] of Object.entries(timings.phases || {})) {
    if (/^[A-Za-z]+$/.test(key) && safeNumber(value) !== null) time[key] = value;
  }
  for (const key of ["preSlotMs", "providerWaitMs", "finalAttestationMs", "spawnGateMs", "afterExitMs"]) {
    if (safeNumber(timings.run?.[key]) !== null) time[key] = timings.run[key];
  }
  return time;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
}

export function scenarios({ client, fixture, settings, transport }) {
  let seq = 0;
  let writeSequence = 0;
  let receivedBytes = 0;
  let mcpCalls = 0;
  const request = async (name, args) => {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 60000, maxTotalTimeout: 60000 });
    mcpCalls++;
    receivedBytes += Buffer.byteLength(JSON.stringify(result), "utf8");
    return result;
  };
  const invoke = async (name, args) => textOf(await request(name, args));
  const lookup = async jobId => JSON.parse(await invoke("get_opencode_job", { jobId, cwd: fixture.repo, detail: true }));
  const finish = jobId => until(() => lookup(jobId), record => terminal.has(record.status));
  const readProbe = (id, suffix) => readFile(path.join(fixture.mock, "run-" + id + suffix), "utf8")
    .then(JSON.parse).catch(error => { if (error.code === "ENOENT") return null; throw error; });
  const register = (scenario, extra = {}) => {
    const id = ++seq;
    const job = { agent: "reviewer", task: "BENCH_" + scenario + "_" + id, cwd: fixture.repo, write: false,
      lockMode: "off", scopeContract: { mode: "read" }, timeoutMs: 30000, ...extra };
    return { id, job };
  };
  const submit = async job => {
    const text = await invoke("enqueue_opencode_job", job);
    const id = /^Job ID: (\S+)/m.exec(text)?.[1];
    if (!id && process.env.BRIDGE_BENCH_DEBUG === "1") console.error(text);
    assert.ok(id, "Queue admission");
    return id;
  };
  const wantAnswer = (text, hash) => {
    // Bridge owns parsing, validation and reporting; the fixture does not inject a result.
    if (!text.includes("BENCH_RESULT_" + hash) && process.env.BRIDGE_BENCH_DEBUG === "1") console.error(text);
    assert.ok(text.includes("BENCH_RESULT_" + hash), "Worker result digest");
  };
  const worker = async (id, expectedHash, eventCount = 1, configuredDelay = settings.providerDelayMs) => {
    const record = await readProbe(id, ".done");
    assert.equal(record?.hash, expectedHash, "Fixture source digest");
    assert.equal(record?.eventCount, eventCount, "Fixture event count");
    assert.ok(record.providerMs >= configuredDelay - 2, "Observed the fixture's configured delay");
    return { hash: record.hash, eventCount: record.eventCount, bytes: record.outputBytes, inputBytes: record.inputBytes,
      providerMs: rounded(record.providerMs), streamMs: rounded(record.streamMs), gateMs: rounded(record.gateMs) };
  };

  function resultData(workers, detail = {}) {
    return {
      evidence: { ...detail, outputs: workers.map(({ hash, eventCount }) => ({ hash, eventCount })) },
      workerMs: workers.reduce((sum, item) => sum + item.providerMs, 0),
      fixtureGateMs: workers.reduce((sum, item) => sum + item.gateMs, 0),
      streamMs: workers.reduce((sum, item) => sum + item.streamMs, 0),
      fixtureInputBytes: workers.reduce((sum, item) => sum + item.inputBytes, 0),
      fixtureOutputBytes: workers.reduce((sum, item) => sum + item.bytes, 0),
    };
  }

  async function queuedPair(contendForSlot) {
    const first = register("queue");
    first.job.task += " BENCH_GATE";
    const second = register("queue");
    const firstId = await submit(first.job);
    await until(() => readProbe(first.id, ".start"), Boolean);
    let secondId;
    try {
      secondId = await submit(second.job);
      if (contendForSlot) {
        await until(() => lookup(secondId), record => record.providerWaitInfo?.waiting === true, 12000);
      } else {
        const waiting = await lookup(secondId);
        assert.ok(["pending", "planned", "blocked"].includes(waiting.status), "Second job queued behind first");
      }
    } finally {
      await writeFile(path.join(fixture.mock, "run-" + first.id + ".release"), "");
    }
    const records = await Promise.all([finish(firstId), finish(secondId)]);
    for (const record of records) {
      assert.equal(record.status, "completed");
      wantAnswer(record.resultText || "", fixture.readHash);
    }
    const [, record] = records;
    const waitMs = Date.parse(record.startedAt) - Date.parse(record.createdAt);
    assert.ok(waitMs > 0, "Persisted queue wait");
    const providerWaitMs = safeNumber(record.providerWaitMs);
    if (contendForSlot) assert.ok(providerWaitMs > 0, "Persisted provider-slot wait");
    return { ...resultData(await Promise.all([worker(first.id, fixture.readHash, 1, settings.queueHoldMs),
      worker(second.id, fixture.readHash, 1, settings.queueHoldMs)]), { providerSlotContended: contendForSlot }),
    queueWaitMs: waitMs, providerWaitMs, phaseMs: readPhaseTimings(record.phaseTimings) };
  }

  async function direct(scenario, extra = {}, expectedHash = fixture.readHash, eventCount = 1, marker = "") {
    const { id, job } = register(scenario, extra);
    if (marker) job.task += " " + marker;
    const result = await request("run_opencode_agent", { ...job, detail: true });
    const text = textOf(result);
    wantAnswer(text, expectedHash);
    assert.match(text, /^Exit code: 0$/m, "Completed MCP direct job");
    assert.doesNotMatch(text, /^OpenCode result rejected\./m, "Bridge accepted the worker output");
    const audit = result._meta?.directRunAudit;
    assert.ok(typeof audit?.runId === "string" && audit.persisted, "Persisted MCP run audit");
    assert.match(text, new RegExp("^Token usage: steps=" + eventCount + "\\b", "m"), "Bridge processed fixture events");
    const phaseMs = parseTimings(text);
    const before = safeNumber(phaseMs["before-agent"]), after = safeNumber(phaseMs["after-agent"]);
    return { ...resultData([await worker(id, expectedHash, eventCount)]), phaseMs,
      bridgeOutsideAgentMs: before !== null && after !== null ? before + after : null, runId: audit.runId };
  }

  const cases = {
    async toolsList() {
      const result = await client.listTools(undefined, { timeout: 10000 });
      receivedBytes += Buffer.byteLength(JSON.stringify(result), "utf8");
      mcpCalls++;
      assert.ok(result.tools.some(tool => tool.name === "run_opencode_agent"));
      return { evidence: { count: result.tools.length, digest: digest([...result.tools].sort((a, b) => a.name.localeCompare(b.name))) } };
    },
    async history() {
      const result = await invoke("list_opencode_jobs", { cwd: fixture.historyRepo, status: "completed", limit: Math.min(settings.history, 100), detail: true });
      const ids = [...new Set(result.match(/\bbench-history-\d{6}\b/g) || [])];
      assert.equal(ids.length, Math.min(settings.history, 100), "History page size");
      return { evidence: { count: ids.length, digest: digest(ids) }, historyRows: settings.history };
    },
    async read() { return direct("read"); },
    async scoped() {
      return direct("scoped", { scopeContract: { mode: "read", read: ["read.txt"], forbidden: ["private.txt"], requiredTools: ["read"] } });
    },
    async stream() { return direct("stream", {}, digest(""), settings.events); },
    async parallel() {
      const jobs = [register("parallel"), register("parallel")];
      const text = await invoke("run_opencode_parallel", { jobs: jobs.map(({ job }) => job), detail: true });
      wantAnswer(text, fixture.readHash);
      assert.equal((text.match(/^Exit code: 0$/gm) || []).length, 2, "Two completed parallel MCP jobs");
      assert.doesNotMatch(text, /^OpenCode result rejected\./m);
      return { ...resultData(await Promise.all(jobs.map(({ id }) => worker(id, fixture.readHash)))), phaseMs: parseTimings(text) };
    },
    async write() {
      const index = writeSequence++;
      const file = "write-" + index + ".txt";
      const written = await direct("write", { agent: "builder", write: true, lockMode: "strict", lockedPaths: [file], allowedEdits: [file],
        validationCommand: "git diff --check", scopeContract: { mode: "write", read: [file], write: [file], allowedEdits: [file] } },
      fixture.writeHash, 1, "BENCH_WRITE_PATH_" + index);
      const run = await lookup(written.runId);
      assert.equal(run.worktrees?.length, 1, "Retained managed worktree");
      const worktreePath = run.worktrees[0].worktreePath;
      const args = { cwd: fixture.repo, worktreePath, allowedEdits: [file], validationCommand: "git diff --check", previewMode: "stat",
        cleanupAfterSuccess: false };
      const measure = async next => {
        const start = performance.now();
        const text = await invoke("integrate_opencode_worktree", next);
        if (!text.includes("Serial integration accepted.") && process.env.BRIDGE_BENCH_DEBUG === "1") console.error(text);
        assert.match(text, /^Serial integration accepted\./m, "Reviewed integration");
        return { text, ms: rounded(performance.now() - start) };
      };
      const preview = await measure({ ...args, dryRun: true });
      const receipt = JSON.parse(/^Preview receipt: (.+)$/m.exec(preview.text)?.[1]);
      assert.match(receipt.patchSha256, /^[0-9a-f]{64}$/);
      const applied = await measure({ ...args, dryRun: false, reviewed: true, previewReceipt: receipt });
      assert.match(applied.text, /^Status: applied$/m);
      assert.equal(digest(await readFile(path.join(fixture.repo, file))), fixture.writeHash, "Patched Git file");
      const previewTiming = parseIntegrationTiming(preview.text);
      const applyTiming = parseIntegrationTiming(applied.text);
      assert.ok(previewTiming && applyTiming, "Bridge integration phase timings");
      return { ...written, integrationPreviewMs: preview.ms, integrationApplyMs: applied.ms,
        previewTiming, applyTiming, landedFile: file,
        evidence: { ...written.evidence, patchSha256: receipt.patchSha256, appliedFileSha256: fixture.writeHash } };
    },
    async queue() { return queuedPair(false); },
    async slot() { return queuedPair(true); },
    async cancel() {
      const { id, job } = register("cancel", { timeoutMs: 45000 });
      const jobId = await submit(job);
      const started = await until(() => readProbe(id, ".start"), Boolean);
      assert.ok(started.childPid > 0 && alive(started.childPid), "Fixture descendant started");
      const tree = settings.resources ? await observeTree(transport.pid, fixture.env).catch(() => null) : null;
      await invoke("cancel_opencode_job", { jobId, cwd: fixture.repo });
      const record = await finish(jobId);
      assert.equal(record.status, "cancelled");
      await until(() => [started.pid, started.childPid].every(pid => !alive(pid)), Boolean, 10000);
      return { outcome: "cancelled", evidence: { fixtureDescendants: 1, fixtureTreeExited: true },
        ...(tree ? { observedProcesses: tree.processes, observedTreeRssBytes: tree.rssBytes } : {}) };
    },
    async refusal() {
      const { job } = register("scoped", { scopeContract: { mode: "read", read: ["missing.txt"], requiredTools: ["read"] } });
      const text = await invoke("run_opencode_agent", { ...job, detail: true });
      if (process.env.BRIDGE_BENCH_DEBUG === "1") console.error(text);
      assert.match(text, /scope_read_setup_failed/i, "Scoped job refused before payload");
      assert.doesNotMatch(text, /BENCH_RESULT_/);
      return { outcome: "refused", evidence: { noPayload: true } };
    },
  };
  const expectedLaunches = { toolsList: 0, history: 0, read: 1, scoped: 1, stream: 1, parallel: 2, write: 1, queue: 2, slot: 2, cancel: 1, refusal: 0 };
  return async (scenario, stage) => {
    const before = (await readdir(fixture.mock)).filter(name => name.endsWith(".start")).length;
    const started = performance.now();
    const previousBytes = receivedBytes;
    const previousCalls = mcpCalls;
    let sample;
    try {
      const result = await cases[scenario]();
      const elapsedMs = rounded(performance.now() - started);
      const launches = (await readdir(fixture.mock)).filter(name => name.endsWith(".start")).length - before;
      assert.equal(launches, expectedLaunches[scenario], "Deterministic fixture worker launches");
      const { runId: _runId, landedFile, ...safeResult } = result;
      if (landedFile) {
        await fixture.git("add", "--", landedFile);
        await fixture.git("commit", "--quiet", "-m", "Record the isolated fixture application");
      }
      sample = { scenario, stage, elapsedMs, workerLaunches: launches, replyBytes: receivedBytes - previousBytes,
        mcpCalls: mcpCalls - previousCalls, outcome: "completed", matched: true, ...safeResult };
    } catch (error) {
      if (process.env.BRIDGE_BENCH_DEBUG === "1") console.error(error);
      sample = { scenario, stage, outcome: "error", matched: false, elapsedMs: rounded(performance.now() - started) };
    }
    return sample;
  };
}
