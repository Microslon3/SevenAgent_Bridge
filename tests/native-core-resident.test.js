import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { createNativeCoreRunner } from "../lib/native-core.js";
import { createCommandRuntime } from "../lib/run-command.js";

const platformSuffix = process.platform === "win32" ? ".exe" : "";
const rustCore = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + platformSuffix, import.meta.url));
const execFileAsync = promisify(execFile);
const { runCommand } = createCommandRuntime({ execFileAsync, isGitExecutable: () => false });
const validation = JSON.stringify({
  command: "git --version", allowlist: ["git"], windows: process.platform === "win32",
  requirePinnedExecutable: false,
});
const patch = "diff --git a/a b/a\n@@\n+content\n";

function fixture(t, launch = spawn) {
  const starts = [];
  const oneShots = [];
  const run = createNativeCoreRunner({
    rustCore, reuseProcess: true,
    spawnWorker: (...args) => {
      const child = launch(...args);
      starts.push(child);
      return child;
    },
    runCommand: (...args) => {
      oneShots.push(args[1][0]);
      return runCommand(...args);
    },
  });
  t.after(() => {
    for (const child of starts) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  });
  return { run, starts, oneShots };
}

test("all three operations share one process and match one-shot replies", async (t) => {
  const { run, starts, oneShots } = fixture(t);
  const once = createNativeCoreRunner({ rustCore, runCommand });
  const commands = [["--git-patch-v1", patch], ["--opencode-metrics-v1", "[]"],
    ["--validation-admission-v1", validation], ["--git-patch-v1", ""]];
  for (const [operation, input] of commands) {
    const expected = await once(operation, input);
    assert.ok(expected);
    assert.deepEqual(await run(operation, input), expected);
  }
  const largePatch = patch.repeat(1_000);
  const largeReply = await run("--git-patch-v1", largePatch);
  assert.equal(largeReply.files.length, 1_000);
  assert.deepEqual(largeReply, await once("--git-patch-v1", largePatch));
  assert.equal(await run("--opencode-metrics-v1", "invalid"), null);
  const next = await run("--validation-admission-v1", validation);
  assert.deepEqual(next.args, ["git", "--version"]);
  assert.equal(starts.length, 1);
  assert.deepEqual(oneShots, []);
});

const catalog = JSON.stringify({
  tools: [{ name: "fixture", inputSchema: { type: "object", $schema: "v1" } }],
  rules: { queueOnlyFields: [], rareJobFields: [], legacyScopeFields: [], fieldDescriptions: {},
    toolFieldDescriptions: {}, toolDescriptions: {}, jobDescription: "job", receiptDescription: "receipt" },
});

test("catalogue support is probed once before sharing the resident process", async (t) => {
  const { run, starts, oneShots } = fixture(t);
  await run("--git-patch-v1", patch);
  const expected = [{ name: "fixture", inputSchema: { type: "object" } }];
  assert.deepEqual(await run("--tools-catalog-v1", catalog), expected);
  assert.deepEqual(await run("--tools-catalog-v1", catalog), expected);
  assert.deepEqual(oneShots, ["--tools-catalog-v1"]);
  assert.equal(starts.length, 1);
});

const providerPolicy = JSON.stringify({ operation: "parse", raw: JSON.stringify([{
  provider: "demo", model: "review", adapter: "@ai-sdk/openai-compatible", origin: "https://provider.example",
}]) });

const pathScopePolicy = JSON.stringify({ operation: "normalizePaths", values: ["src\\\\a.js", "./src//b.js"] });
const scopeContractPolicy = JSON.stringify({ operation: "normalizePolicy", raw: { version: 1 } });
const queueRetryPolicy = JSON.stringify({ operation: "autoIntegrationDelay", round: 1 });
const openCodeStream = JSON.stringify({ stdout: JSON.stringify({ type: "text", sessionID: "s", part: { type: "text", id: "p", text: "done", time: { end: 1 } } }), maxAssistantResponseChars: 100 });
const queueRequeue = JSON.stringify({ operation: "readTerminal", dbPath: "C:\\missing\\bridge-state.sqlite", jobId: "a" });
const pipelineStore = JSON.stringify({ operation: "prepareClaim", dbPath: "C:\\missing\\bridge-state.sqlite", pipelineId: "p" });
const stateSchema = JSON.stringify({ dbPath: "C:\\missing\\bridge-state.sqlite" });
const statePrune = JSON.stringify({ dbPath: "C:\\missing\\bridge-state.sqlite", nowMs: 1, queueCutoff: "", auditCutoff: 0, auditCutoffIso: "", terminalPipelineMaxRows: 1, terminalJobMaxRows: 1, terminalIntegrationMaxRows: 1 });
const worktreePolicy = JSON.stringify({ operation: "cleanupDecision", cleanupMode: "never", hasPath: false, success: false, branch: "", expectedBranchOid: "", actualBranchOid: "" });
const worktreeRegistry = JSON.stringify({ operation: "status", dbPath: "C:\\missing\\bridge-state.sqlite", worktreePath: "p", cwd: "c" });
const directRunAudit = JSON.stringify({ operation: "prune", dbPath: "C:\\missing\\bridge-state.sqlite", maxRows: 1, retentionCutoffIso: "", now: "", orphanRunIds: [] });
const stateCrypto = JSON.stringify({ operation: "decrypt", key: "c2hvcnQ=", envelope: "{}", aad: "" });
const worktreeFiles = JSON.stringify({ operation: "discover", root: "C:\\missing\\worktrees", knownPaths: [], maxBytes: 1, maxEntries: 1 });

test("queue requeue support is probed once before sharing the resident process", async (t) => {
  const { run, starts, oneShots } = fixture(t);
  await run("--git-patch-v1", patch);
  const first = await run("--queue-requeue-v2", queueRequeue);
  assert.equal(first.ok, false);
  assert.deepEqual(await run("--queue-requeue-v2", queueRequeue), first);
  assert.deepEqual(oneShots, ["--queue-requeue-v2"]);
  assert.equal(starts.length, 1);
});

test("pipeline store support is probed once before sharing the resident process", async (t) => {
  const { run, starts, oneShots } = fixture(t);
  await run("--git-patch-v1", patch);
  const first = await run("--pipeline-store-v2", pipelineStore);
  assert.equal(first.ok, false);
  assert.deepEqual(await run("--pipeline-store-v2", pipelineStore), first);
  assert.deepEqual(oneShots, ["--pipeline-store-v2"]);
  assert.equal(starts.length, 1);
});

test("state schema support is probed once before sharing the resident process", async (t) => {
  const { run, starts, oneShots } = fixture(t);
  await run("--git-patch-v1", patch);
  const first = await run("--state-schema-v1", stateSchema);
  assert.equal(first.ok, false);
  assert.deepEqual(await run("--state-schema-v1", stateSchema), first);
  assert.deepEqual(oneShots, ["--state-schema-v1"]);
  assert.equal(starts.length, 1);
});

test("state prune support is probed once before sharing the resident process", async (t) => {
  const { run, starts, oneShots } = fixture(t);
  await run("--git-patch-v1", patch);
  const first = await run("--state-prune-v2", statePrune);
  assert.equal(first.ok, false);
  assert.deepEqual(await run("--state-prune-v2", statePrune), first);
  assert.deepEqual(oneShots, ["--state-prune-v2"]);
  assert.equal(starts.length, 1);
});

test("worktree policy support is probed once before sharing the resident process", async (t) => {
  const { run, starts, oneShots } = fixture(t);
  await run("--git-patch-v1", patch);
  const first = await run("--worktree-policy-v1", worktreePolicy);
  assert.equal(first.action, "skip");
  assert.deepEqual(await run("--worktree-policy-v1", worktreePolicy), first);
  assert.deepEqual(oneShots, ["--worktree-policy-v1"]);
  assert.equal(starts.length, 1);
});

test("worktree registry support is probed once before sharing the resident process", async (t) => {
  const { run, starts, oneShots } = fixture(t);
  await run("--git-patch-v1", patch);
  const first = await run("--worktree-registry-v1", worktreeRegistry);
  assert.equal(first.ok, false);
  assert.deepEqual(await run("--worktree-registry-v1", worktreeRegistry), first);
  assert.deepEqual(oneShots, ["--worktree-registry-v1"]);
  assert.equal(starts.length, 1);
});

test("direct run audit support is probed once before sharing the resident process", async (t) => {
  const { run, starts, oneShots } = fixture(t);
  await run("--git-patch-v1", patch);
  const first = await run("--direct-run-audit-v1", directRunAudit);
  assert.equal(first.ok, false);
  assert.deepEqual(await run("--direct-run-audit-v1", directRunAudit), first);
  assert.deepEqual(oneShots, ["--direct-run-audit-v1"]);
  assert.equal(starts.length, 1);
});

test("state crypto support is probed once before sharing the resident process", async (t) => {
  const { run, starts, oneShots } = fixture(t);
  await run("--git-patch-v1", patch);
  const first = await run("--state-crypto-v1", stateCrypto);
  assert.equal(first.ok, false);
  assert.deepEqual(await run("--state-crypto-v1", stateCrypto), first);
  assert.deepEqual(oneShots, ["--state-crypto-v1"]);
  assert.equal(starts.length, 1);
});

test("worktree files support is probed once before sharing the resident process", async (t) => {
  const { run, starts, oneShots } = fixture(t);
  await run("--git-patch-v1", patch);
  const first = await run("--worktree-files-v1", worktreeFiles);
  assert.equal(first.ok, true);
  assert.deepEqual(await run("--worktree-files-v1", worktreeFiles), first);
  assert.deepEqual(oneShots, ["--worktree-files-v1"]);
  assert.equal(starts.length, 1);
});

test("OpenCode stream support is probed once before sharing the resident process", async (t) => {
  const { run, starts, oneShots } = fixture(t);
  await run("--git-patch-v1", patch);
  const first = await run("--opencode-stream-v1", openCodeStream);
  assert.equal(first.finalText, "done");
  assert.deepEqual(await run("--opencode-stream-v1", openCodeStream), first);
  assert.deepEqual(oneShots, ["--opencode-stream-v1"]);
  assert.equal(starts.length, 1);
});

test("queue retry support is probed once before sharing the resident process", async (t) => {
  const { run, starts, oneShots } = fixture(t);
  await run("--git-patch-v1", patch);
  assert.deepEqual(await run("--queue-retry-v1", queueRetryPolicy), { ok: true, delayMs: 10000 });
  assert.deepEqual(await run("--queue-retry-v1", queueRetryPolicy), { ok: true, delayMs: 10000 });
  assert.deepEqual(oneShots, ["--queue-retry-v1"]);
  assert.equal(starts.length, 1);
});

test("scope contract support is probed once before sharing the resident process", async (t) => {
  const { run, starts, oneShots } = fixture(t);
  await run("--git-patch-v1", patch);
  const first = await run("--scope-contract-v1", scopeContractPolicy);
  assert.equal(first.ok, true);
  assert.equal(first.policy.sharedFiles[0], "package.json");
  assert.deepEqual(await run("--scope-contract-v1", scopeContractPolicy), first);
  assert.deepEqual(oneShots, ["--scope-contract-v1"]);
  assert.equal(starts.length, 1);
});

test("path scope support is probed once before sharing the resident process", async (t) => {
  const { run, starts, oneShots } = fixture(t);
  await run("--git-patch-v1", patch);
  assert.deepEqual(await run("--path-scope-v1", pathScopePolicy), { ok: true, paths: ["src/a.js", "src/b.js"] });
  assert.deepEqual(await run("--path-scope-v1", pathScopePolicy), { ok: true, paths: ["src/a.js", "src/b.js"] });
  assert.deepEqual(oneShots, ["--path-scope-v1"]);
  assert.equal(starts.length, 1);
});

test("provider route support is probed once before sharing the resident process", async (t) => {
  const { run, starts, oneShots } = fixture(t);
  await run("--git-patch-v1", patch);
  const expected = { ok: true, routes: [{
    provider: "demo", model: "review", adapter: "@ai-sdk/openai-compatible", origin: "https://provider.example",
  }] };
  assert.deepEqual(await run("--provider-route-v1", providerPolicy), expected);
  assert.deepEqual(await run("--provider-route-v1", providerPolicy), expected);
  const responsesRoute = { ...expected.routes[0], adapter: "@ai-sdk/openai", basePath: "/zen/v1" };
  const responsesPolicy = JSON.stringify({ operation: "parse", raw: JSON.stringify([responsesRoute]) });
  const responsesExpected = { ok: true, routes: [responsesRoute] };
  assert.deepEqual(await run("--provider-route-v2", responsesPolicy), responsesExpected);
  assert.deepEqual(await run("--provider-route-v2", responsesPolicy), responsesExpected);
  assert.deepEqual(oneShots, ["--provider-route-v1", "--provider-route-v2"]);
  assert.equal(starts.length, 1);
});

test("an older core keeps its resident session when the catalogue opcode is unavailable", async (t) => {
  const starts = [];
  let catalogueProbes = 0;
  const run = createNativeCoreRunner({
    rustCore, reuseProcess: true,
    spawnWorker: (...args) => {
      const child = spawn(...args);
      starts.push(child);
      return child;
    },
    runCommand: (...args) => {
      if (args[1][0] === "--tools-catalog-v1") {
        catalogueProbes++;
        return { exitCode: 2, stdout: "" };
      }
      return runCommand(...args);
    },
  });
  t.after(() => starts.forEach(child => { if (child.exitCode === null && child.signalCode === null) child.kill(); }));
  assert.ok(await run("--git-patch-v1", patch));
  assert.equal(await run("--tools-catalog-v1", catalog), null);
  assert.ok(await run("--git-patch-v1", patch));
  assert.equal(await run("--tools-catalog-v1", catalog), null);
  assert.equal(catalogueProbes, 1);
  assert.equal(starts.length, 1);
});

test("a concurrent operation dispatches independently while the resident is busy", async (t) => {
  const { run, starts, oneShots } = fixture(t);
  const [parsed, admitted] = await Promise.all([
    run("--git-patch-v1", patch), run("--validation-admission-v1", validation),
  ]);
  assert.equal(parsed.files[0].added, 1);
  assert.deepEqual(admitted.args, ["git", "--version"]);
  assert.deepEqual(oneShots, ["--validation-admission-v1"]);
  assert.equal(starts.length, 1);
});

test("a binary without the resident protocol falls back within the request budget", async (t) => {
  const { run, starts, oneShots } = fixture(t, (_executable, _args, options) =>
    spawn(process.execPath, ["-e", "process.exit(2)"], options));
  assert.equal((await run("--git-patch-v1", patch)).files[0].added, 1);
  assert.deepEqual((await run("--validation-admission-v1", validation)).args, ["git", "--version"]);
  assert.equal(starts.length, 1);
  assert.deepEqual(oneShots, ["--git-patch-v1", "--validation-admission-v1"]);
});

test("abort retires the resident with a reply outstanding and permits the next call", async (t) => {
  let stall;
  const wrote = Promise.withResolvers();
  const { run, starts, oneShots } = fixture(t, (executable, args, options) => {
    if (stall) return spawn(executable, args, options);
    stall = spawn(process.execPath, ["-e", 'process.stdout.write("BRIDGE-CORE/1\\n");process.stdin.resume()'], options);
    const write = stall.stdin.write;
    stall.stdin.write = function(...args) {
      wrote.resolve();
      return write.apply(this, args);
    };
    return stall;
  });
  const abort = new AbortController();
  const response = run("--git-patch-v1", patch, { signal: abort.signal });
  stall.ref();
  const exited = once(stall, "exit");
  const framed = await Promise.race([wrote.promise.then(() => true), response.then(() => false)]);
  assert.equal(framed, true);
  abort.abort();
  assert.equal(await response, null);
  await exited;
  assert.equal((await run("--git-patch-v1", patch)).files[0].added, 1);
  assert.equal(starts.length, 2);
  assert.deepEqual(oneShots, []);
});

test("a stalled protocol negotiation consumes only the shared timeout budget", { timeout: 7_000 }, async (t) => {
  const { run, starts, oneShots } = fixture(t, (_executable, _args, options) =>
    spawn(process.execPath, ["-e", "process.stdin.resume()"], options));
  const result = run("--validation-admission-v1", validation);
  starts[0].ref();
  const exited = once(starts[0], "exit");
  assert.equal(await result, null);
  await exited;
  assert.deepEqual(oneShots, []);
});

test("a relay can exit promptly with an idle worker; the worker exits after owner EOF", async () => {
  const moduleUrl = new URL("../lib/native-core.js", import.meta.url).href;
  const snippet = [
    'import {spawn} from "node:child_process";',
    'import {createNativeCoreRunner} from ' + JSON.stringify(moduleUrl) + ';',
    'const run = createNativeCoreRunner({rustCore:process.argv[1],reuseProcess:true,',
    'runCommand:()=>{throw new Error("unexpected fallback")},',
    'spawnWorker:(...args)=>{const child=spawn(...args);console.log(child.pid);return child}});',
    'if (!(await run("--git-patch-v1", ""))) process.exitCode = 1;',
  ].join("\n");
  const { stdout } = await execFileAsync(process.execPath,
    ["--input-type=module", "-e", snippet, rustCore], { timeout: 5_000 });
  const workerPid = Number(stdout.trim());
  assert.ok(Number.isInteger(workerPid) && workerPid > 0);
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      process.kill(workerPid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return;
      throw error;
    }
    await delay(20);
  }
  assert.fail("Idle worker survived its owner closing STDIN");
});
