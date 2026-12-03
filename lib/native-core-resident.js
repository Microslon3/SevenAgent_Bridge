// Reuse a single Bridge core while a request can finish within the caller's budget.
import path from "node:path";
import { spawn } from "node:child_process";

const HELLO = Buffer.from("BRIDGE-CORE/1\n");
const MAX_OUTPUT_BYTES = 30 * 1024 * 1024;
const IDLE_TIMEOUT_MS = 30_000;
const RETRY_DELAY_MS = 30_000;

const OPCODES = new Map([
  ["--opencode-metrics-v1", 1],
  ["--git-patch-v1", 2],
  ["--validation-admission-v1", 3],
  ["--tools-catalog-v1", 4],
  ["--lock-snapshot-v1", 5],
  ["--lock-mutation-v1", 6],
  ["--queue-ownership-v1", 9],
  ["--queue-heartbeat-v1", 10],
  ["--queue-recovery-v1", 11],
]);

function readBytes(stream, length, signal) {
  return new Promise((resolve, reject) => {
    const finish = (error, bytes) => {
      stream.removeListener("readable", read);
      stream.removeListener("end", closed);
      stream.removeListener("close", closed);
      signal.removeEventListener("abort", aborted);
      if (error) reject(error);
      else resolve(bytes);
    };
    const closed = () => finish(new Error("Native core response pipe closed"));
    const aborted = () => finish(new Error("Native core response cancelled"));
    const read = () => {
      const bytes = stream.read(length);
      if (Buffer.isBuffer(bytes) && bytes.length === length) finish(null, bytes);
      else if (bytes !== null || stream.destroyed || stream.readableEnded) closed();
    };
    stream.on("readable", read);
    stream.once("end", closed);
    stream.once("close", closed);
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
    else read();
  });
}

export function createResidentCore(executable, spawnWorker = spawn) {
  let worker = null;
  let active = false;
  let retryAfter = 0;

  function retire(current) {
    if (worker !== current) return;
    worker = null;
    clearTimeout(current.idleTimer);
    const { child } = current;
    child.stdin.destroy();
    child.stdout.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }

  function start() {
    const child = spawnWorker(executable, ["--serve-v1"], {
      cwd: path.dirname(executable), env: {}, shell: false, windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const current = { child, ready: false, idleTimer: null };
    worker = current;
    child.once("close", () => retire(current));
    child.on("error", () => retire(current));
    child.stdin.on("error", () => retire(current));
    child.stdout.on("error", () => retire(current));
    // The RPC deadline keeps the parent alive while it awaits a reply. Idle pipes
    // do not hold the MCP server open, so the child sees EOF when its owner exits.
    child.unref();
    child.stdin.unref?.();
    child.stdout.unref?.();
    return current;
  }

  // Undefined permits the one-shot path. A null result leaves a dispatched
  // mutation's outcome unconfirmed, so its caller must reconcile it with SQLite.
  return async function runResident(operation, input, timeoutMs, callerSignal) {
    const opcode = OPCODES.get(operation);
    if (!opcode || active || performance.now() < retryAfter) return undefined;
    if (callerSignal?.aborted || timeoutMs <= 0) return null;

    active = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal;
    let current;
    let dispatched = false;
    try {
      current = worker || start();
      clearTimeout(current.idleTimer);
      const { stdin, stdout } = current.child;
      if (!current.ready) {
        const hello = await readBytes(stdout, HELLO.length, signal);
        if (!HELLO.equals(hello)) throw new Error("Unrecognized native core protocol");
        current.ready = true;
      }

      const header = Buffer.alloc(5);
      header[0] = opcode;
      header.writeUInt32BE(Buffer.byteLength(input), 1);
      dispatched = true;
      stdin.write(header);
      stdin.write(input);
      const length = (await readBytes(stdout, 4, signal)).readUInt32BE();
      if (length > MAX_OUTPUT_BYTES) throw new Error("Native core response exceeds the byte limit");
      if (length === 0) return null;
      const body = await readBytes(stdout, length, signal);
      return JSON.parse(body.toString("utf8"));
    } catch {
      if (current) retire(current);
      if (!callerSignal?.aborted) retryAfter = performance.now() + RETRY_DELAY_MS;
      // Once a mutation was sent, a broken pipe cannot tell us whether it committed.
      return signal.aborted || (dispatched && operation === "--lock-mutation-v1") ? null : undefined;
    } finally {
      clearTimeout(timer);
      active = false;
      if (current && current === worker) {
        current.idleTimer = setTimeout(() => retire(current), IDLE_TIMEOUT_MS);
        current.idleTimer.unref();
      }
    }
  };
}
