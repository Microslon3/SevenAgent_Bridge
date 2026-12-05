// Binary, bounded cat-file protocol for an isolated integration index.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { getTrustedGitExecutable } from "./git-executable.js";

const HEADER_MAX_BYTES = 128;
const LF = 10;

function batchOutput(stdout) {
  const chunks = stdout[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);

  async function fill() {
    while (!pending.length) {
      const { value, done } = await chunks.next();
      if (done) return false;
      pending = value;
    }
    return true;
  }

  async function header() {
    const pieces = [];
    let bytes = 0;
    while (await fill()) {
      const lineEnd = pending.indexOf(LF);
      const length = lineEnd < 0 ? pending.length : lineEnd;
      bytes += length;
      if (bytes > HEADER_MAX_BYTES) throw new Error("Git object batch header exceeded its byte limit.");
      pieces.push(pending.subarray(0, length));
      pending = pending.subarray(length + (lineEnd >= 0 ? 1 : 0));
      if (lineEnd >= 0) return Buffer.concat(pieces, bytes).toString("latin1");
    }
    throw new Error("Git object batch ended before a complete header.");
  }

  async function fingerprint(size, needsLinkText) {
    const hash = createHash("sha256");
    const decoder = needsLinkText ? new StringDecoder("utf8") : null;
    let linkText = "";
    while (size > 0) {
      if (!(await fill())) throw new Error("Git object batch ended during a blob.");
      const length = Math.min(size, pending.length);
      const blob = pending.subarray(0, length);
      hash.update(blob);
      if (decoder) linkText += decoder.write(blob);
      pending = pending.subarray(length);
      size -= length;
    }
    if (!(await fill()) || pending[0] !== LF) throw new Error("Git object batch has a missing blob delimiter.");
    pending = pending.subarray(1);
    return { sha256: hash.digest("hex"), linkText: decoder ? linkText + decoder.end() : "" };
  }

  return {
    header,
    fingerprint,
    async expectEnd() {
      if (await fill()) throw new Error("Git object batch returned unexpected extra output.");
    },
  };
}

function blobSize(header, objectId) {
  const match = /^([0-9a-f]+) blob (0|[1-9][0-9]*)$/.exec(header);
  const size = Number(match?.[2]);
  if (!match || match[1] !== objectId || !Number.isSafeInteger(size)) {
    throw new Error("Git object batch returned an unexpected object header.");
  }
  return size;
}

async function runBatch(mode, objectIds, {
  cwd, gitEnv, signal, timeoutMs, batchTimeoutMs, admit, trustedArgs, trustedEnv, launch,
}, read) {
  signal?.throwIfAborted();
  const args = ["cat-file", mode];
  const admission = await admit(args, cwd, gitEnv);
  if (!admission?.ok) throw new Error(admission?.error || "Git object batch could not confirm repository admission.");
  signal?.throwIfAborted();
  const stalled = new AbortController();
  const deadline = AbortSignal.timeout(batchTimeoutMs);
  const stop = AbortSignal.any([deadline, stalled.signal, ...(signal ? [signal] : [])]);
  const child = launch(getTrustedGitExecutable(), trustedArgs(args), {
    cwd, env: trustedEnv(gitEnv), shell: false, windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"], signal: stop, killSignal: "SIGKILL",
  });
  let processError = false;
  child.on("error", () => { processError = true; });
  const closed = new Promise(resolve => child.once("close", resolve));
  // Keep the per-object timeout while bounding the whole phase with the Git heavy budget.
  const watchdog = setTimeout(() => stalled.abort(), timeoutMs);
  const input = Readable.from((function* () {
    for (const id of objectIds) yield `${id}\n`;
  })());
  const writing = pipeline(input, child.stdin);
  const reading = (async () => {
    const output = batchOutput(child.stdout);
    const result = await read(output, () => watchdog.refresh());
    await output.expectEnd();
    return result;
  })();
  try {
    const [result, , exitCode] = await Promise.all([reading, writing, closed]);
    if (exitCode !== 0 || processError || stop.aborted) {
      throw new Error("Git object batch did not exit successfully.");
    }
    return result;
  } catch (error) {
    child.kill("SIGKILL");
    child.stdin.destroy();
    child.stdout.destroy();
    await closed;
    if (stop.aborted) throw new Error("Git object batch was cancelled or timed out.");
    throw error;
  } finally {
    clearTimeout(watchdog);
  }
}

export async function readGitObjectFingerprints({
  cwd, gitEnv, format, entries, maxFileBytes, maxTotalBytes, signal, admit, trustedArgs, trustedEnv,
  launch = spawn, timeoutMs = 15_000, batchTimeoutMs = timeoutMs,
}) {
  const objectIdPattern = format === "sha1" ? /^[0-9a-f]{40}$/ : /^[0-9a-f]{64}$/;
  if (format !== "sha1" && format !== "sha256") throw new Error("Unsupported Git object format.");
  const objects = new Map();
  for (const { objectId, needsLinkText } of entries) {
    if (!objectIdPattern.test(objectId)) throw new Error("An isolated index entry lacks an exact Git object ID.");
    if (needsLinkText || !objects.has(objectId)) objects.set(objectId, Boolean(needsLinkText));
  }
  if (!objects.size) return new Map();

  const options = { cwd, gitEnv, signal, timeoutMs, batchTimeoutMs, admit, trustedArgs, trustedEnv, launch };
  const sizes = await runBatch("--batch-check", objects.keys(), options, async (output, progress) => {
    const sizes = new Map();
    for (const id of objects.keys()) {
      sizes.set(id, blobSize(await output.header(), id));
      progress();
    }
    return sizes;
  });
  let total = 0;
  for (const { file, objectId } of entries) {
    const size = sizes.get(objectId);
    if (size > maxFileBytes || size > maxTotalBytes - total) {
      const message = size > maxFileBytes
        ? `Integration file ${file} is ${size} bytes, above CODEX_OPENCODE_MAX_SNAPSHOT_FILE_BYTES=${maxFileBytes}; exact ownership evidence is unavailable.`
        : `Integration evidence exceeds CODEX_OPENCODE_MAX_SNAPSHOT_TOTAL_BYTES=${maxTotalBytes}.`;
      throw Object.assign(new Error(message), { errorType: "snapshot_safety_limit_exceeded" });
    }
    total += size;
  }
  return runBatch("--batch", objects.keys(), options, async (output, progress) => {
    const fingerprints = new Map();
    for (const [id, needsLinkText] of objects) {
      const size = blobSize(await output.header(), id);
      if (size !== sizes.get(id)) throw new Error("Git object size changed between batch reads.");
      fingerprints.set(id, await output.fingerprint(size, needsLinkText));
      progress();
    }
    return fingerprints;
  });
}
