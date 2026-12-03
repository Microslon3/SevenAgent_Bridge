import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  binaryTextFilesInPatch, createNativeGitPatchInspector, diffStatFromPatch, patchFileEntries,
} from "../lib/git-patch.js";
import { createNativeCoreRunner } from "../lib/native-core.js";
import { createCommandRuntime } from "../lib/run-command.js";
import { createWorktreeRuntime } from "../lib/worktrees.js";

const suffix = process.platform === "win32" ? ".exe" : "";
const rustCore = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + suffix, import.meta.url));
const { runCommand } = createCommandRuntime({ execFileAsync: promisify(execFile), isGitExecutable: () => false });
const inspect = createNativeGitPatchInspector(createNativeCoreRunner({ runCommand, rustCore }));

const headers = [
  "diff --git a/plain.txt b/plain.txt",
  "diff --git a/docs/my old file b/docs/my new file",
  "diff --git a/old \"b/new\\303\\251.txt\"",
  "diff --git \"a/old\\303\\251.txt\" b/renamed.txt",
  'diff --git "a/we\\"ird\\\\name.txt" "b/we\\"ird\\\\name.txt"',
  'diff --git "a/a\\a\\b\\t\\n\\v\\f\\r.txt" "b/a\\a\\b\\t\\n\\v\\f\\r.txt"',
  'diff --git "a/invalid\\377.txt" "b/invalid\\777.txt"',
  'diff --git "a/ends.png" "b/ends.png\\n"',
  "diff --git a/logo.png b/logo.PNG",
  "diff --git a/puzzle 🧩.txt b/puzzle 🧩.txt",
  'diff --git "a/broken.png b/broken.png',
  "diff --git a/empty b/",
  "diff --git a/ old b/newer.txt",
  "diff --git a/one b/fragment \"b/path with spaces.txt\"",
  "diff --git a/old b/line\u2028separator",
  'diff --git a/stale "b/a\\q.txt"',
];
const frames = [
  ["new file mode 100644", "+++ /ignored", "@@ -0 +1 @@", "+++ content", " context"],
  ["deleted file mode 100644", "--- /ignored", "@@", "--- content", "-end"],
  ["GIT binary patch", "literal 1", "fixture", "GIT binary patch"],
  ["Binary files a/test and b/test differ", "deleted file mode 100644"],
  ["+++ b/no-hunk", "--- a/no-hunk", "@@", "+addition", "@@", "-removal"],
  ["GIT binary patch additional text", "@@", "+GIT binary patch"],
];
const patchFrom = (header, frame, eol = "\n") => [header, ...frame, ""].join(eol);
const legacy = (patch) => ({
  files: patchFileEntries(patch),
  stat: diffStatFromPatch(patch),
  unreadableBinaryPaths: binaryTextFilesInPatch(patch),
});

test("Rust and JavaScript agree on files, statistics and binary decisions for 64 streams", async () => {
  for (let seed = 0; seed < 64; seed++) {
    const patch = seed === 0 ? "" : Array.from({ length: 10 }, (_, i) =>
      patchFrom(headers[(seed * 3 + i * 7) % headers.length],
        frames[(seed * 7 + i) % frames.length], (seed + i) % 4 === 0 ? "\r\n" : "\n")).join("");
    assert.deepEqual(await inspect(patch), legacy(patch), "patch " + seed);
  }
});

test("worktree summaries consume the native response and retain the compatibility route", async () => {
  const patch = patchFrom(headers[0], frames[0]);
  const result = await inspect(patch);
  let inspections = 0;
  let emittedStat;
  const deps = {
    CONFIG: {},
    createPatchFromWorkingTree: async () => ({ ok: true, patch, changedFiles: ["plain.txt"] }),
    truncateText: (value) => value,
  };
  const runtime = createWorktreeRuntime({
    ...deps,
    inspectNativeGitPatch: async () => {
      inspections++;
      emittedStat = result.stat;
      return result;
    },
  });
  const worktree = { path: "test-fixture" };
  const output = await runtime.collectWorktreeDiff(worktree);
  assert.equal(inspections, 1);
  assert.equal(output.diffStat, emittedStat);
  assert.deepEqual(output, await createWorktreeRuntime(deps).collectWorktreeDiff(worktree));
});

test("the protocol drops invalid replies, invalid Unicode and over-budget patches", async () => {
  assert.equal(await inspect("\ud800"), null);
  assert.equal(await inspect("+".repeat(8 * 1024 * 1024 + 1)), null);
  for (const body of [null, { files: [], unreadableBinaryPaths: [""] }, { files: [null], stat: "", unreadableBinaryPaths: [] }]) {
    const invalid = createNativeGitPatchInspector(async () => body);
    assert.equal(await invalid("diff --git a/a b/b"), null);
  }
});
