// Native worktree byte measurement and discovery parity.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createWorktreeFilesNative } from "../lib/worktree-files-native.js";

const suffix = process.platform === "win32" ? ".exe" : "";
const rustCore = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + suffix, import.meta.url));
const run = async (operation, input) => {
  const result = spawnSync(rustCore, [operation], { input, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};
const files = createWorktreeFilesNative({ runNativeCore: run });

async function referenceMeasure(worktreePath, { maxBytes, maxEntries }) {
  const root = path.resolve(worktreePath);
  const rootDetails = await lstat(root);
  if (rootDetails.isSymbolicLink() || !rootDetails.isDirectory()) throw new Error("not a directory");
  const stack = [root];
  let bytes = 0;
  let entriesSeen = 0;
  while (stack.length) {
    const directory = stack.pop();
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      entriesSeen += 1;
      if (entriesSeen > maxEntries) return maxBytes + 1;
      const absolute = path.resolve(directory, entry.name);
      const details = await lstat(absolute);
      if (details.isDirectory() && !details.isSymbolicLink()) stack.push(absolute);
      else bytes += Number(details.size || 0);
      if (bytes > maxBytes) return bytes;
    }
  }
  return bytes;
}

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-worktree-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "sub"), { recursive: true });
  await writeFile(path.join(root, "a.txt"), "abc");
  await writeFile(path.join(root, "sub", "b.txt"), "hello");
  return root;
}

test("native measurement matches the JavaScript walk", async (t) => {
  const root = await fixture(t);
  for (const options of [
    { maxBytes: 10_000, maxEntries: 10_000 },
    { maxBytes: 4, maxEntries: 10_000 },
    { maxBytes: 10_000, maxEntries: 1 },
  ]) {
    const native = await files.measure({ root, ...options });
    assert.equal(native.ok, true);
    assert.equal(native.bytes, await referenceMeasure(root, options));
  }
  assert.equal(await files.measure({ root: path.join(root, "a.txt"), maxBytes: 10, maxEntries: 10 }), undefined);
});

test("discovery skips known paths and never follows a link", async (t) => {
  const root = await fixture(t);
  const known = await files.discover({ root, knownPaths: [path.join(root, "sub")], maxBytes: 10_000, maxEntries: 10_000 });
  assert.deepEqual(known.rows, []);
  const all = await files.discover({ root, knownPaths: [], maxBytes: 10_000, maxEntries: 10_000 });
  assert.equal(all.rows.length, 1);
  assert.equal(all.rows[0].path, path.resolve(root, "sub"));
  assert.equal(all.rows[0].status, "retained");
  assert.equal(all.rows[0].measuredBytes, 5);

  const outside = await mkdtemp(path.join(tmpdir(), "bridge-worktree-files-target-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, "outside.txt"), "outside");
  try {
    await symlink(outside, path.join(root, "link"), process.platform === "win32" ? "junction" : "dir");
    const linked = await files.discover({ root, knownPaths: [], maxBytes: 10_000, maxEntries: 10_000 });
    const row = linked.rows.find(item => item.path === path.resolve(root, "link"));
    assert.equal(row.status, "cleanup_failed");
    assert.equal(row.measuredBytes, 10_001);
    const measured = await files.measure({ root, maxBytes: 10_000, maxEntries: 10_000 });
    assert.equal(measured.bytes, await referenceMeasure(root, { maxBytes: 10_000, maxEntries: 10_000 }));
  } catch (error) {
    if (!["EPERM", "EACCES", "UNKNOWN"].includes(error?.code)) throw error;
  }
});

test("missing roots and malformed replies fall back", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-worktree-files-"));
  try {
    assert.deepEqual((await files.discover({ root: path.join(root, "missing"), knownPaths: [], maxBytes: 10, maxEntries: 10 })).rows, []);
  } finally { await rm(root, { recursive: true, force: true }); }
  const malformed = createWorktreeFilesNative({ runNativeCore: async () => ({ ok: true, bytes: "8" }) });
  assert.equal(await malformed.measure({ root: "x", maxBytes: 1, maxEntries: 1 }), undefined);
  assert.equal(await malformed.discover({ root: "x", knownPaths: [] }), undefined);
});
