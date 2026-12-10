import { constants } from "node:fs";
import { lstat, open, mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_FORBIDDEN_EDIT_PATHS } from "./scope-contract.js";

// OpenCode's native read tool evaluates permissions relative to the worktree.
export const SCOPED_OPENCODE_VERSION = "1.18.32";
const controlName = /^(?:\.git|\.opencode|\.claude|\.agents|agents\.md|claude\.md|context\.md)$/i;
const unsupportedPathCharacter = /[\\:*?[\]{}!<>"|\x00-\x1f\x7f]/;
const reservedWindowsName = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
const denyAll = { permission: "*", pattern: "*", action: "deny" };
export const REPOSITORY_READ_TOOLS = Object.freeze(["read", "glob", "grep"]);
export const REPOSITORY_WRITE_TOOLS = Object.freeze([...REPOSITORY_READ_TOOLS, "edit", "write"]);

function invalidPath(relative) {
  return typeof relative !== "string" || relative.split("/").some(part =>
    !part || part === "." || part === ".." || /[. ]$/.test(part)
    || controlName.test(part) || reservedWindowsName.test(part) || unsupportedPathCharacter.test(part));
}

function sameFile(left, right, { pathToHandle = false } = {}) {
  // Older Windows Node builds omit the volume ID on lstat but return it on fstat.
  const sameVolume = left.dev === right.dev || (pathToHandle && process.platform === "win32" && left.dev === 0n);
  return left.isFile() && right.isFile() && sameVolume && left.ino !== 0n && left.ino === right.ino
    && left.nlink === 1n && right.nlink === 1n && left.size === right.size
    && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

export async function readVerifiedRegularFile(input, { before, maxBytes, verifyPath }) {
  if (!before.isFile() || before.nlink !== 1n) {
    throw Object.assign(new Error("Only ordinary files without other links are supported."), { code: "UNSAFE_FILE" });
  }
  if (before.size > BigInt(maxBytes)) {
    throw Object.assign(new Error("The file exceeds the byte limit."), { code: "FILE_TOO_LARGE" });
  }
  const handle = await open(input, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const opened = await handle.stat({ bigint: true });
    if (!sameFile(before, opened, { pathToHandle: true })) throw new Error("A file changed while opening.");
    await verifyPath(input);
    if (!sameFile(before, await lstat(input, { bigint: true }))) throw new Error("A file changed while opening.");
    const bytes = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("A file changed while reading.");
      offset += bytesRead;
    }
    if (!sameFile(opened, await handle.stat({ bigint: true }))) throw new Error("A file changed while reading.");
    return bytes;
  } finally {
    await handle.close();
  }
}

export async function projectReadScope(sourceDir, destination, files, {
  assertNoLinkedPath, forbidden, maxFiles, maxBytes, signal,
}) {
  if (!files.length || files.length > maxFiles || files.some(invalidPath)) {
    throw new Error("scope.read requires a bounded list of concrete, repository-relative files. Use file paths without patterns or control directories.");
  }
  const source = await realpath(sourceDir);
  const allowedPatterns = [];
  const seen = new Set();
  let total = 0;
  for (const relative of files) {
    signal?.throwIfAborted();
    if (forbidden(relative)) throw new Error("A scope.read file overlaps scope.forbidden.");
    const input = path.join(source, relative);
    await assertNoLinkedPath(input, "scope.read");
    const canonical = await realpath(input);
    if (path.relative(input, canonical) !== "") throw new Error("A scope.read path resolves through an alias.");
    const actual = path.relative(source, canonical).split(path.sep).join("/");
    const key = process.platform === "win32" ? actual.toLowerCase() : actual;
    if (seen.has(key)) continue;
    const before = await lstat(input, { bigint: true });
    const bytes = await readVerifiedRegularFile(input, {
      before,
      maxBytes: maxBytes - total,
      verifyPath: (file) => assertNoLinkedPath(file, "scope.read"),
    });
    const output = path.join(destination, actual);
    await mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
    await writeFile(output, bytes, { flag: "wx", mode: 0o600 });
    total += bytes.length;
    seen.add(key);
    allowedPatterns.push(actual.split("/").join(path.sep));
  }
  return allowedPatterns;
}

export function scopedReadPolicy(patterns) {
  return { "*": "deny", read: Object.fromEntries([...new Set(patterns)].map(name => [name, "allow"])) };
}

export function repositoryReadPolicy() {
  return { "*": "deny", ...Object.fromEntries(REPOSITORY_READ_TOOLS.map(tool => [tool, "allow"])) };
}

export function repositoryReadToolsAllowed({ tools, permission } = {}) {
  if (!Array.isArray(permission) || permission.some(rule => typeof rule?.permission !== "string"
    || typeof rule.pattern !== "string" || typeof rule.action !== "string")) return false;
  return REPOSITORY_READ_TOOLS.every(tool => {
    const rules = permission.filter(rule => rule.permission === tool || /[^a-zA-Z0-9_.:-]/.test(rule.permission));
    const defaultIndex = rules.findLastIndex(rule => (rule.permission === tool || rule.permission === "*") && rule.pattern === "*");
    return tools?.[tool] === true && defaultIndex >= 0 && rules[defaultIndex].action === "allow"
      && rules.slice(defaultIndex + 1).every(rule => rule.action === "allow");
  });
}

export function repositoryWriterPolicy(raw) {
  const { tools, permission } = raw || {};
  if (!REPOSITORY_WRITE_TOOLS.every(tool => tools?.[tool] === true) || !Array.isArray(permission)) return null;
  if (permission.some(rule => typeof rule?.permission !== "string" || typeof rule.pattern !== "string"
    || !["allow", "ask", "deny"].includes(rule.action))) return null;

  const policy = { "*": "deny" };
  // OpenCode's write tool uses the edit permission. Keep the source role's ordered file rules.
  for (const tool of [...REPOSITORY_READ_TOOLS, "edit"]) {
    const defaultIndex = permission.findLastIndex(rule => (rule.permission === tool || rule.permission === "*") && rule.pattern === "*");
    if (defaultIndex < 0 || permission[defaultIndex].action !== "allow") return null;
    const rules = new Map([["*", "allow"]]);
    for (const rule of permission.slice(defaultIndex + 1)) {
      if (rule.permission !== tool && rule.permission !== "*") {
        if (/[^a-zA-Z0-9_.:-]/.test(rule.permission)) return null;
        continue;
      }
      // Config objects cannot represent duplicate keys or preserve positions of index keys.
      if (/^(?:0|[1-9]\d*)$/.test(rule.pattern)) return null;
      rules.delete(rule.pattern);
      rules.set(rule.pattern, rule.action === "ask" ? "deny" : rule.action);
    }
    if (tool === "edit" && (rules.size !== DEFAULT_FORBIDDEN_EDIT_PATHS.length + 1
      || DEFAULT_FORBIDDEN_EDIT_PATHS.some(pattern => rules.get(pattern) !== "deny"))) return null;
    policy[tool] = Object.fromEntries(rules);
  }
  return policy;
}

export function verifyScopedReader(raw, agent, metadata, patterns, toolOutputPattern) {
  const grants = [...new Set(patterns)].map(pattern => ({ permission: "read", pattern, action: "allow" }));
  return verifyRepositoryWorker(raw, agent, metadata, ["read"], grants, toolOutputPattern);
}

export function verifyRepositoryReader(raw, agent, metadata, toolOutputPattern) {
  const grants = REPOSITORY_READ_TOOLS.map(permission => ({ permission, pattern: "*", action: "allow" }));
  return verifyRepositoryWorker(raw, agent, metadata, REPOSITORY_READ_TOOLS, grants, toolOutputPattern);
}

export function verifyRepositoryWriter(raw, agent, metadata, policy, toolOutputPattern) {
  const rules = Object.entries(policy).filter(([permission]) => permission !== "*")
    .flatMap(([permission, patterns]) => Object.entries(patterns).map(([pattern, action]) => ({ permission, pattern, action })));
  return verifyRepositoryWorker(raw, agent, metadata, REPOSITORY_WRITE_TOOLS, rules, toolOutputPattern);
}

function verifyRepositoryWorker(raw, agent, metadata, tools, rules, toolOutputPattern) {
  const expected = [denyAll, ...rules];
  // V1 appends a directory boundary for the isolated runtime's tool output store.
  if (toolOutputPattern) expected.push({ permission: "external_directory", pattern: toolOutputPattern, action: "allow" });
  const actual = Array.isArray(raw?.permission) ? raw.permission.slice(-expected.length) : [];
  const normalized = value => String(value).replaceAll("\\", "/");
  return raw?.name === agent && raw.mode === metadata.mode
    && raw.model?.providerID === metadata.provider && raw.model?.modelID === metadata.model
    && String(raw.variant || "") === String(metadata.variant || "")
    && rules.length > 0 && tools.every(tool => raw.tools?.[tool] === true)
    && Object.entries(raw.tools).every(([tool, enabled]) => tools.includes(tool) || enabled === false)
    && actual.length === expected.length
    && actual.every((rule, index) => rule?.permission === expected[index].permission
      && rule.action === expected[index].action && normalized(rule.pattern) === normalized(expected[index].pattern));
}
