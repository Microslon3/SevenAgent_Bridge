import { constants } from "node:fs";
import { lstat, open, mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";

// OpenCode's native read tool evaluates permissions relative to the worktree.
export const SCOPED_OPENCODE_VERSION = "1.18.32";
const controlName = /^(?:\.git|\.opencode|\.claude|\.agents|agents\.md|claude\.md|context\.md)$/i;
const unsupportedPathCharacter = /[\\:*?[\]{}!<>"|\x00-\x1f\x7f]/;
const reservedWindowsName = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
const denyAll = { permission: "*", pattern: "*", action: "deny" };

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
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(maxBytes - total)) {
      throw new Error("scope.read supports ordinary files within the byte limit. List the needed files explicitly; directories and linked files are refused.");
    }
    const handle = await open(input, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    let bytes;
    try {
      const opened = await handle.stat({ bigint: true });
      if (!sameFile(before, opened, { pathToHandle: true })) throw new Error("A scoped file changed while opening.");
      await assertNoLinkedPath(input, "scope.read");
      if (!sameFile(before, await lstat(input, { bigint: true }))) throw new Error("A scoped file changed while opening.");
      bytes = Buffer.alloc(Number(before.size));
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw new Error("A scoped file changed while copying.");
        offset += bytesRead;
      }
      if (!sameFile(opened, await handle.stat({ bigint: true }))) throw new Error("A scoped file changed while copying.");
    } finally {
      await handle.close();
    }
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

export function verifyScopedReader(raw, agent, metadata, patterns, toolOutputPattern) {
  const expected = [denyAll, ...[...new Set(patterns)].map(pattern => ({ permission: "read", pattern, action: "allow" }))];
  // V1 appends a directory boundary for its tool output store. It grants no
  // read permission: every read still has to match one projected file.
  if (toolOutputPattern) expected.push({ permission: "external_directory", pattern: toolOutputPattern, action: "allow" });
  const actual = Array.isArray(raw?.permission) ? raw.permission.slice(-expected.length) : [];
  const normalized = value => String(value).replaceAll("\\", "/");
  return raw?.name === agent && raw.mode === metadata.mode
    && raw.model?.providerID === metadata.provider && raw.model?.modelID === metadata.model
    && String(raw.variant || "") === String(metadata.variant || "")
    && raw.tools?.read === true && Object.entries(raw.tools).every(([tool, enabled]) => tool === "read" || enabled === false)
    && actual.length === expected.length
    && actual.every((rule, index) => rule?.permission === expected[index].permission
      && rule.action === expected[index].action && normalized(rule.pattern) === normalized(expected[index].pattern));
}
