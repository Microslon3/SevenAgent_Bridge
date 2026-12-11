// Changed-file snapshots: file fingerprints, EOL-aware content comparison and Git changed-path evidence.
// Extracted from server.js in modularization round M-001.

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, readlink } from "node:fs/promises";
import path from "node:path";
import { integrationFingerprintMode } from "./integration.js";
import { createPathMatcher, normalizeFilesystemCase, normalizeLockPath, normalizeLockPathList } from "./paths.js";
import { DEFAULT_FORBIDDEN_EDIT_PATHS } from "./scope-contract.js";

const MAX_SNAPSHOT_IO_CONCURRENCY = 16;
let availableSnapshotIo = MAX_SNAPSHOT_IO_CONCURRENCY;
const waitingSnapshotIo = [];

function drainSnapshotIoWaiters() {
  while (waitingSnapshotIo[0]?.size <= availableSnapshotIo) {
    const next = waitingSnapshotIo.shift();
    next.removeAbortListener();
    availableSnapshotIo -= next.size;
    next.resolve();
  }
}

async function withSnapshotIoWindow(size, work, signal) {
  signal?.throwIfAborted();
  if (waitingSnapshotIo.length === 0 && size <= availableSnapshotIo) {
    availableSnapshotIo -= size;
  } else {
    await new Promise((resolve, reject) => {
      const waiter = { size, resolve };
      const cancel = () => {
        const index = waitingSnapshotIo.indexOf(waiter);
        if (index === -1) return;
        waitingSnapshotIo.splice(index, 1);
        waiter.removeAbortListener();
        reject(signal.reason);
        drainSnapshotIoWaiters();
      };
      waiter.removeAbortListener = () => signal?.removeEventListener("abort", cancel);
      waitingSnapshotIo.push(waiter);
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
    });
  }
  try {
    signal?.throwIfAborted();
    return await work();
  } finally {
    availableSnapshotIo += size;
    drainSnapshotIoWaiters();
  }
}

async function collectSnapshot(files, concurrency, inspect, collect, signal) {
  signal?.throwIfAborted();
  const snapshot = new Map();
  for (let offset = 0; offset < files.length; offset += concurrency) {
    const window = files.slice(offset, offset + concurrency);
    await withSnapshotIoWindow(window.length, async () => {
      signal?.throwIfAborted();
      const inspected = await Promise.allSettled(window.map(async file => inspect(file)));
      const started = [];
      // Check limits in input order before starting the corresponding read.
      // An earlier read can still fail before a later path's admission error.
      for (let index = 0; index < inspected.length; index += 1) {
        try {
          signal?.throwIfAborted();
          const result = inspected[index];
          if (result.status === "rejected") throw result.reason;
          started.push(collect(result.value, window[index]));
        } catch (error) {
          started.push(Promise.reject(error));
          break;
        }
      }
      const collected = await Promise.allSettled(started);
      for (let index = 0; index < collected.length; index += 1) {
        const result = collected[index];
        if (result.status === "rejected") throw result.reason;
        snapshot.set(window[index], result.value);
      }
      signal?.throwIfAborted();
    }, signal);
  }
  return snapshot;
}

function requireSameSnapshotEntry(pathDetails, details, pathToHandle = false) {
  // Older Windows Node builds can omit the volume ID on lstat.
  const sameVolume = pathDetails.dev === details.dev
    || (pathToHandle && process.platform === "win32" && pathDetails.dev === 0n);
  if (!sameVolume || pathDetails.ino === 0n || pathDetails.ino !== details.ino
    || pathDetails.size !== details.size || pathDetails.mode !== details.mode
    || pathDetails.mtimeNs !== details.mtimeNs || pathDetails.ctimeNs !== details.ctimeNs) {
    throw new Error("A snapshot file changed during collection.");
  }
}

async function hashSnapshotFile(absolute, expected, signal) {
  signal?.throwIfAborted();
  const handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const opened = await handle.stat({ bigint: true });
    requireSameSnapshotEntry(expected, opened, true);
    const size = Number(opened.size);
    const buffer = Buffer.allocUnsafe(Math.min(size, 64 * 1024));
    const hash = createHash("sha256");
    for (let offset = 0; offset < size;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
      if (bytesRead === 0) throw new Error("A snapshot file changed during collection.");
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    requireSameSnapshotEntry(opened, await handle.stat({ bigint: true }));
    requireSameSnapshotEntry(expected, await lstat(absolute, { bigint: true }));
    signal?.throwIfAborted();
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

function missingSnapshotFile(error) {
  if (error?.code === "ENOENT") return "missing";
  throw error;
}

function snapshotSafetyLimit(message) {
  return Object.assign(new Error(message), { errorType: "snapshot_safety_limit_exceeded" });
}

function reserveSnapshotBytes(total, size, limit) {
  const reserved = total + size;
  if (reserved > limit) {
    throw snapshotSafetyLimit(`Integration evidence exceeds CODEX_OPENCODE_MAX_SNAPSHOT_TOTAL_BYTES=${limit}.`);
  }
  return reserved;
}

async function inspectSnapshotPath(absolute) {
  try {
    return { absolute, details: await lstat(absolute, { bigint: true }) };
  } catch (error) {
    return missingSnapshotFile(error);
  }
}

function metadataFingerprint(details) {
  return `metadata:${details.size}:${details.mtimeMs}:${details.ctimeMs}:${details.mode}:${details.isSymbolicLink() ? "link" : "file"}`;
}

function snapshotMetadata(absolute) {
  return lstat(absolute).then(metadataFingerprint, missingSnapshotFile);
}

// Runtime dependencies are supplied by the server so imports do not initialize bridge state.
export function createFileSnapshotRuntime({ CONFIG, gitChangedFileLists, integrationTimed, runCommand, runGitReadOnlyCommand }) {
const snapshotIoConcurrency = Number.isSafeInteger(CONFIG.snapshotIoConcurrency)
  ? Math.max(1, Math.min(CONFIG.snapshotIoConcurrency, MAX_SNAPSHOT_IO_CONCURRENCY)) : 1;
async function fileFingerprint(cwd, file, { metadataOnly = false } = {}) {
  const base = cwd || process.cwd();
  try {
    if (metadataOnly) {
      const details = await lstat(path.resolve(base, file));
      return metadataFingerprint(details);
    }
    const content = await readFile(path.resolve(base, file));
    return createHash("sha256").update(content).digest("hex");
  } catch {
    return "missing";
  }
}

// The permission bits a rollback restores (exact on POSIX; libuv never reports exec bits on
// Windows). Fingerprints never use them directly: see integrationFingerprintMode.
function durableFileMode(details) {
  return process.platform === "win32" ? Number(details.mode) & 0o111 : Number(details.mode) & 0o7777;
}

// Git tracks one bit of a regular file's mode, executable or not, and only where it can see
// it: never on Windows, never with core.fileMode=false. Every integration fingerprint
// (`file:<mode>:<sha256>`) uses this one rule, whether it comes from the disk, from a
// simulated index entry (100755 -> exec) or from a journal preimage. The simulation used to
// write 0o111 for 100755 while the disk reported 0 on Windows and 0o644/0o755 on POSIX, so
// every patch touching an executable (and on POSIX every patch) failed as a content mismatch
// and recovery quarantined it. Journal pre_mode keeps the raw permission bits (rows written
// on this machine hold 0) and passes through the same rule when read, so no migration.
const INTEGRATION_WORKTREE_RULES = new Map();
async function integrationWorktreeRules(cwd) {
  const key = path.resolve(cwd || process.cwd());
  if (!INTEGRATION_WORKTREE_RULES.has(key)) {
    if (INTEGRATION_WORKTREE_RULES.size >= 256) INTEGRATION_WORKTREE_RULES.clear();
    INTEGRATION_WORKTREE_RULES.set(key, (async () => {
      const [fileMode, symlinks] = await Promise.all([
        runCommand("git", ["config", "--bool", "--get", "core.filemode"], key, 1000 * 15),
        runCommand("git", ["config", "--bool", "--get", "core.symlinks"], key, 1000 * 15),
      ]);
      const value = (result) => (result.exitCode === 0 ? String(result.stdout || "").trim() : "");
      return {
        execBit: process.platform !== "win32" && value(fileMode) !== "false",
        // Git for Windows checks a 120000 entry out as a plain file holding the target unless
        // core.symlinks is true; elsewhere symlinks are the default.
        symlinks: value(symlinks) ? value(symlinks) === "true" : process.platform !== "win32",
      };
    })());
  }
  return INTEGRATION_WORKTREE_RULES.get(key);
}

async function exactIntegrationFileSnapshot(cwd, files, { signal } = {}) {
  signal?.throwIfAborted();
  let totalBytes = 0n;
  const rules = await integrationWorktreeRules(cwd);
  const base = path.resolve(cwd || process.cwd());
  const maxFileBytes = BigInt(CONFIG.maxSnapshotFileBytes);
  const maxTotalBytes = BigInt(CONFIG.maxSnapshotTotalBytes);

  return collectSnapshot(normalizeLockPathList(files), snapshotIoConcurrency, file => inspectSnapshotPath(path.resolve(base, file)), (entry, file) => {
    if (entry === "missing") return entry;
    const { absolute, details } = entry;
    if (details.isSymbolicLink()) {
      return readlink(absolute).then(async target => {
        requireSameSnapshotEntry(details, await lstat(absolute, { bigint: true }));
        return `link:${target}`;
      });
    }
    if (!details.isFile()) {
      const error = new Error(`Integration evidence contains an unsupported non-file path: ${file}`);
      error.errorType = "snapshot_safety_limit_exceeded";
      throw error;
    }
    if (details.size > maxFileBytes) {
      const error = new Error(`Integration file ${file} is ${details.size} bytes, above CODEX_OPENCODE_MAX_SNAPSHOT_FILE_BYTES=${CONFIG.maxSnapshotFileBytes}; exact rollback evidence is unavailable.`);
      error.errorType = "snapshot_safety_limit_exceeded";
      throw error;
    }
    totalBytes = reserveSnapshotBytes(totalBytes, details.size, maxTotalBytes);
    const mode = integrationFingerprintMode(durableFileMode(details), rules);
    return hashSnapshotFile(absolute, details, signal).then(hash => `file:${mode}:${hash}`);
  }, signal);
}

function snapshotMismatches(expected, actual, files) {
  return normalizeLockPathList(files).filter((file) => expected.get(file) !== actual.get(file));
}

function regularFileFingerprint(value) {
  const match = /^file:(\d+):([0-9a-f]{64})$/.exec(String(value || ""));
  return match ? { mode: match[1], sha256: match[2] } : null;
}

function crlfToLfBytes(content) {
  const output = Buffer.allocUnsafe(content.length);
  let outputLength = 0;
  let converted = false;
  for (let index = 0; index < content.length; index += 1) {
    const byte = content[index];
    if (byte === 0x0d) {
      if (content[index + 1] !== 0x0a) return null;
      output[outputLength] = 0x0a;
      outputLength += 1;
      index += 1;
      converted = true;
      continue;
    }
    output[outputLength] = byte;
    outputLength += 1;
  }
  return converted ? output.subarray(0, outputLength) : null;
}

function gitEolRecordsFromOutput(stdout) {
  const records = new Map();
  for (const record of String(stdout || "").split("\0").filter(Boolean)) {
    const separator = record.indexOf("\t");
    if (separator < 0) continue;
    const file = normalizeLockPath(record.slice(separator + 1));
    if (file) records.set(file, record.slice(0, separator));
  }
  return records;
}

async function integrationContentMismatches(cwd, expected, actual, files, { eolRecords = null } = {}) {
  const mismatches = [];
  for (const file of normalizeLockPathList(files)) {
    const expectedValue = expected.get(file);
    const actualValue = actual.get(file);
    if (expectedValue === actualValue) continue;
    const expectedFile = regularFileFingerprint(expectedValue);
    const actualFile = regularFileFingerprint(actualValue);
    if (!expectedFile || !actualFile || expectedFile.mode !== actualFile.mode) {
      mismatches.push(file);
      continue;
    }
    let eolRecord = eolRecords instanceof Map ? String(eolRecords.get(file) || "") : "";
    let untrackedInRealIndex = false;
    if (!(eolRecords instanceof Map)) {
      const eol = await runGitReadOnlyCommand(["--literal-pathspecs", "ls-files", "--eol", "-z", "--", file], cwd, 1000 * 15);
      eolRecord = eol.exitCode === 0 ? (String(eol.stdout || "").split("\0").find(Boolean) || "") : "";
      // Recovery reads the real index, where a file the patch adds has no entry and so no eol
      // record, although the checkout conversion wrote it with CRLF like any other text file.
      untrackedInRealIndex = eol.exitCode === 0 && !eolRecord;
    }
    if (!untrackedInRealIndex && !/^i\/(?:lf|none)\s+w\/crlf\s+/.test(eolRecord)) {
      mismatches.push(file);
      continue;
    }
    try {
      const content = await readFile(path.resolve(cwd, file));
      const physicalSha256 = createHash("sha256").update(content).digest("hex");
      const normalized = physicalSha256 === actualFile.sha256 ? crlfToLfBytes(content) : null;
      const normalizedSha256 = normalized ? createHash("sha256").update(normalized).digest("hex") : "";
      if (normalizedSha256 !== expectedFile.sha256) mismatches.push(file);
    } catch {
      mismatches.push(file);
    }
  }
  return mismatches;
}

function changedPathSetEvidence(expectedFiles, actualFiles) {
  const expected = normalizeLockPathList(expectedFiles);
  const actual = normalizeLockPathList(actualFiles);
  const expectedKeys = new Set(expected.map((file) => normalizeFilesystemCase(file)));
  const actualKeys = new Set(actual.map((file) => normalizeFilesystemCase(file)));
  return {
    missingFiles: expected.filter((file) => !actualKeys.has(normalizeFilesystemCase(file))),
    unexpectedFiles: actual.filter((file) => !expectedKeys.has(normalizeFilesystemCase(file))),
  };
}

async function shouldAvoidSnapshotContent(cwd, file, forbidden = createPathMatcher(DEFAULT_FORBIDDEN_EDIT_PATHS, cwd)) {
  if (forbidden(file)) {
    return true;
  }
  try {
    const details = await lstat(path.resolve(cwd || process.cwd(), file));
    return details.size > CONFIG.maxSnapshotFileBytes || details.isSymbolicLink();
  } catch {
    return false;
  }
}

function gitChangedFileSnapshot(...args) {
  return integrationTimed("changedFileSnapshot", () => gitChangedFileSnapshotUntimed(...args));
}

async function gitChangedFileSnapshotUntimed(cwd, options = {}) {
  const { ordinary, ignored } = await gitChangedFileSnapshotParts(cwd, options);
  return new Map([...ordinary, ...ignored]);
}

// Ordinary (tracked-dirty and untracked) entries and ignored entries apart: git apply never
// writes ignored files, so integration decides on the ordinary part, and ignored metadata
// only feeds the preview-receipt identity.
async function gitChangedFileSnapshotParts(cwd, { includeIgnored = true, signal } = {}) {
  signal?.throwIfAborted();
  const { ordinary: ordinaryFiles, all: allFiles } = await gitChangedFileLists(cwd, { includeIgnored });
  const ordinarySet = new Set(ordinaryFiles);
  const ignoredFiles = allFiles.filter(file => !ordinarySet.has(file));
  // Ignored files have their own bound (groupIgnoredFiles).
  if (ordinarySet.size > CONFIG.maxSnapshotFiles) {
    throw snapshotSafetyLimit(`Changed-file snapshot limit exceeded: ${ordinarySet.size} files exceeds CODEX_OPENCODE_MAX_SNAPSHOT_FILES=${CONFIG.maxSnapshotFiles}.`);
  }

  const ignoredGroups = groupIgnoredFiles(ignoredFiles);
  const forbidden = createPathMatcher(DEFAULT_FORBIDDEN_EDIT_PATHS, cwd);
  const base = path.resolve(cwd || process.cwd());
  const maxFileBytes = BigInt(CONFIG.maxSnapshotFileBytes);
  const maxTotalBytes = BigInt(CONFIG.maxSnapshotTotalBytes);
  let totalBytes = 0n;
  const ordinary = await collectSnapshot([...ordinarySet], snapshotIoConcurrency, async file => {
    const absolute = path.resolve(base, file);
    if (forbidden(file)) return snapshotMetadata(absolute);
    const entry = await inspectSnapshotPath(absolute);
    if (entry === "missing") return entry;
    if (entry.details.isSymbolicLink() || entry.details.size > maxFileBytes) {
      return snapshotMetadata(absolute);
    }
    return entry.details.isFile() ? entry : "missing";
  }, entry => {
    if (typeof entry === "string") return entry;
    totalBytes = reserveSnapshotBytes(totalBytes, entry.details.size, maxTotalBytes);
    return hashSnapshotFile(entry.absolute, entry.details, signal);
  }, signal);
  const ignored = await collectSnapshot([...ignoredGroups.keys()], snapshotIoConcurrency, async entry => {
    const files = ignoredGroups.get(entry);
    if (files.length === 1 && files[0] === entry && !entry.endsWith("/")) {
      return snapshotMetadata(path.resolve(base, entry));
    }
    // Git listed the members. Group changes can be observed through names alone.
    const hash = createHash("sha256");
    for (const file of files) hash.update(`${file}\0`);
    return `group:${files.length}:${hash.digest("hex")}`;
  }, value => value, signal);
  return { ordinary, ignored };
}

// Ignored files inside regenerable directories (build outputs, virtualenvs, caches) are
// grouped under that directory, always, whatever their count: grouping only above a limit
// flooded changedFilesBetween with thousands of paths when a build crossed the limit
// mid-job. Files matching the default forbidden paths (.env, *.pem, *.key, secrets/) keep
// their own entry so scope checks still see them, and all other ignored files stay per file.
const REGENERABLE_IGNORED_DIRECTORY = /^(?:node_modules|\.venv|venv|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.tox|\.nox|\.cache|\.gradle|\.next|\.vs|build|dist|out|target|obj|bin|debug|release|x64|x86|coverage|htmlcov|\.eggs|cmakefiles|cmake-build-[^/]*|[^/]*\.egg-info)$/i;

// Same set as DEFAULT_FORBIDDEN_EDIT_PATHS, as one regex: isWithinAnyPath per ignored file
// cost about 6 s per snapshot on 30000 build files, several times per integration.
const FORBIDDEN_LOOKING_PATH = /(?:^|\/)(?:\.env(?:\.[^/]*)?|[^/]*\.pem|[^/]*\.key)$|(?:^|\/)secrets\//i;
// The same set as gitignore-style exclude patterns (they match in every directory).
const FORBIDDEN_LOOKING_EXCLUDE_PATTERNS = [".env", ".env.*", "*.pem", "*.key", "secrets/"];

function groupIgnoredFiles(ignoredFiles, { limit = CONFIG.maxIgnoredSnapshotFiles } = {}) {
  const groups = new Map();
  for (const file of [...ignoredFiles].sort()) {
    const segments = file.split("/");
    const groupDepth = segments.slice(0, -1).findIndex((segment) => REGENERABLE_IGNORED_DIRECTORY.test(segment));
    const entry = groupDepth >= 0 && !FORBIDDEN_LOOKING_PATH.test(file)
      ? `${segments.slice(0, groupDepth + 1).join("/")}/`
      : file;
    const members = groups.get(entry) || [];
    members.push(file);
    groups.set(entry, members);
  }
  if (groups.size > limit) {
    const error = new Error(`Ignored-file snapshot limit exceeded: ${groups.size} ignored entries outside build/cache directories exceeds CODEX_OPENCODE_MAX_IGNORED_SNAPSHOT_FILES=${limit}.`);
    error.errorType = "snapshot_safety_limit_exceeded";
    throw error;
  }
  return groups;
}

function changedFilesBetween(before, after) {
  const files = [...new Set([...before.keys(), ...after.keys()])].sort();
  return files.filter((file) => before.get(file) !== after.get(file));
}
  return { fileFingerprint, durableFileMode, INTEGRATION_WORKTREE_RULES, integrationWorktreeRules, exactIntegrationFileSnapshot, snapshotMismatches, regularFileFingerprint, crlfToLfBytes, gitEolRecordsFromOutput, integrationContentMismatches, changedPathSetEvidence, shouldAvoidSnapshotContent, gitChangedFileSnapshot, gitChangedFileSnapshotUntimed, gitChangedFileSnapshotParts, REGENERABLE_IGNORED_DIRECTORY, FORBIDDEN_LOOKING_PATH, FORBIDDEN_LOOKING_EXCLUDE_PATTERNS, groupIgnoredFiles, changedFilesBetween };
}
