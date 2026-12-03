import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const suffix = process.platform === "win32" ? ".exe" : "";
const core = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + suffix, import.meta.url));

const mockSource = [
  'const { createInterface } = require("node:readline");',
  'if (process.argv[2] !== "--rust-mcp-backend-v1") process.exit(2);',
  'const reader = createInterface({ input: process.stdin });',
  'let lastNotification = null;',
  'reader.on("close", () => { if (!process.env.FIXTURE_STALL) process.exit(0) });',
  'reader.on("line", (line) => {',
  '  let message; try { message = JSON.parse(line) } catch { return }',
  '  if (!Object.hasOwn(message, "id")) { lastNotification = message; return; }',
  '  if (message.method === "fixture/crash") process.exit(17);',
  '  const value = message.method === "initialize"',
  '    ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} },',
  '        serverInfo: { name: "fixture", version: "1" } }',
  '    : { method: message.method, params: message.params, lastNotification, backendPid: process.pid };',
  '  process.stdout.write(JSON.stringify({jsonrpc:"2.0", id:message.id, result:value}) + "\\n");',
  '});',
  'if (process.env.FIXTURE_STALL) setInterval(() => {}, 250);',
].join("\n");

async function fixture(t, { stall = false } = {}) {
  const home = await mkdtemp(path.join(tmpdir(), "rust-mcp-stdio-"));
  const mock = path.join(home, "mock-server.cjs");
  await writeFile(mock, mockSource);
  const spawnOptions = { windowsHide: true, env: { ...process.env, NODE_OPTIONS: "", FIXTURE_STALL: stall ? "1" : "" } };
  const child = spawn(core, ["--mcp-stdio-v1", process.execPath, mock], spawnOptions);
  child.stdin.on("error", () => {});
  child.stderr.resume();
  const closed = once(child, "close");
  const pending = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    await rm(home, { recursive: true, force: true });
  });
  const send = (method, id, params) => {
    const request = { jsonrpc: "2.0", id, method, params };
    let timer;
    return new Promise((resolve, reject) => {
      pending.set(id, resolve);
      timer = setTimeout(() => reject(new Error("Timed out waiting for " + method)), 4_000);
      child.stdin.write(JSON.stringify(request) + "\r\n");
    }).finally(() => { pending.delete(id); clearTimeout(timer); });
  };
  return { child, closed, send };
}

async function gone(pid) {
  assert.ok(Number.isInteger(pid) && pid > 0);
  for (let index = 0; index < 70; index++) {
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === "ESRCH") return; throw error; }
    await delay(20);
  }
  assert.fail("MCP backend survived its frontend");
}

test("initialization and tool traffic are passed through, while legacy ping is handled in Rust", async (t) => {
  const { child, closed, send } = await fixture(t);
  const before = await send("ping", "before");
  assert.equal(before.result.method, "ping");
  const init = await send("initialize", 1, { protocolVersion: "2025-11-25" });
  assert.equal(init.result.protocolVersion, "2025-11-25");
  assert.deepEqual(await send("ping", "проверка"), { jsonrpc: "2.0", id: "проверка", result: {} });
  assert.deepEqual(await send("ping", -15), { jsonrpc: "2.0", id: -15, result: {} });
  assert.equal((await send("ping", "with-params", {})).result.method, "ping");

  const note = { jsonrpc: "2.0", method: "notifications/initialized" };
  child.stdin.write(JSON.stringify(note) + "\n");
  const result = await send("tools/call", "tool", { name: "health", arguments: { note: "кириллица\nand newline" } });
  assert.equal(result.result.params.arguments.note, "кириллица\nand newline");
  assert.deepEqual(result.result.lastNotification, note);

  child.stdin.end();
  assert.deepEqual(await closed, [0, null]);
  await gone(result.result.backendPid);
});

test("unknown protocol versions keep ping on the backend", async (t) => {
  const { child, closed, send } = await fixture(t);
  await send("initialize", 1, { protocolVersion: "2026-07-28" });
  const reply = await send("ping", 2);
  assert.equal(reply.result.method, "ping");
  child.stdin.end();
  assert.deepEqual(await closed, [0, null]);
});

test("backend failure exits even while the MCP client keeps stdin open", async (t) => {
  const { child, closed, send } = await fixture(t);
  await send("initialize", 1, { protocolVersion: "2025-11-25" });
  child.stdin.write('{"jsonrpc":"2.0","id":9,"method":"fixture/crash"}\n');
  assert.deepEqual(await closed, [17, null]);
});

test("an unresponsive backend is killed within the frontend shutdown budget", { timeout: 7_000 }, async (t) => {
  const { child, closed, send } = await fixture(t, { stall: true });
  const { result } = await send("ping", 1);
  child.stdin.end();
  assert.deepEqual(await closed, [1, null]);
  await gone(result.backendPid);
});

test("oversized frames are rejected and terminate the backend", { timeout: 7_000 }, async (t) => {
  const { child, closed, send } = await fixture(t);
  const { result } = await send("ping", 1);
  child.stdin.write(Buffer.alloc(10 * 1024 * 1024 + 1, 0x61));
  assert.deepEqual(await closed, [1, null]);
  await gone(result.backendPid);
});

test("the native entry requires explicit absolute backend paths", async () => {
  const run = promisify(execFile);
  await assert.rejects(run(core, ["--mcp-stdio-v1", "node", "server.js"]), (error) =>
    error.code === 1 && error.stderr.includes("InvalidInput") && error.stdout === "");
});
