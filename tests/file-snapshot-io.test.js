import assert from "node:assert/strict";
import fs, { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { preAgentFileSnapshots } from "../lib/execute-job.js";
import { createFileSnapshotRuntime } from "../lib/file-snapshot.js";

async function checkProbeOverlap(capture) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(path.join(temp, "snapshot-io-test-"));
  assert.equal(path.dirname(await realpath(root)), temp);
  const files = ["second-alphabetically.txt", "first-alphabetically.txt"];
  const [delayedPath, otherPath] = files.map(file => path.join(root, file));
  const firstStarted = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  let otherStarted = false;
  const originalLstat = fs.lstat;
  let snapshot;

  try {
    await writeFile(delayedPath, "first");
    await writeFile(otherPath, "second");

    const runtime = createFileSnapshotRuntime({
      CONFIG: { snapshotIoConcurrency: 2, maxSnapshotFiles: 10, maxSnapshotFileBytes: 32, maxSnapshotTotalBytes: 64 },
      gitChangedFileLists: async () => ({ ordinary: files, all: files }),
    });
    runtime.INTEGRATION_WORKTREE_RULES.set(root, Promise.resolve({ execBit: false, symlinks: false }));

    fs.lstat = async (target, options) => {
      if (target === delayedPath) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      if (target === otherPath) otherStarted = true;
      return originalLstat(target, options);
    };
    syncBuiltinESMExports();

    snapshot = capture(runtime, root, files);
    await Promise.race([
      firstStarted.promise,
      snapshot.then(() => assert.fail("Snapshot finished without probing the first input file")),
    ]);
    await setImmediate();
    assert.equal(otherStarted, true, "The next path should be probed while the first probe is pending");
    releaseFirst.resolve();
    assert.deepEqual([...(await snapshot).keys()], files);
  } finally {
    releaseFirst.resolve();
    await snapshot?.catch(() => {});
    fs.lstat = originalLstat;
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  }
}

test("exact snapshots overlap file probes and keep paths in input order", () =>
  checkProbeOverlap((runtime, cwd, files) => runtime.exactIntegrationFileSnapshot(cwd, files)));

test("changed snapshots overlap file probes and keep paths in input order", () =>
  checkProbeOverlap(async (runtime, cwd) => (await runtime.gitChangedFileSnapshotParts(cwd)).ordinary));

test("continued worktree pre-spawn reads one snapshot and separates ordinary from ignored", async () => {
  const ordinary = new Map([["tracked.js", "file:1"], [".env", "metadata:protected"]]);
  const ignored = new Map([["coverage/", "group:1:"], ["cache.tmp", "metadata:ignored"]]);
  const signal = new AbortController().signal;
  const calls = [];
  const runtime = {
    async gitChangedFileSnapshotParts(cwd, options) {
      calls.push({ cwd, options });
      return { ordinary, ignored };
    },
  };
  const views = await preAgentFileSnapshots(runtime, "/repo/worktree", { continued: true, signal });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cwd, "/repo/worktree");
  assert.equal(calls[0].options.signal, signal);
  assert.deepEqual([...views.beforeFiles], [
    ["tracked.js", "file:1"],
    [".env", "metadata:protected"],
    ["coverage/", "group:1:"],
    ["cache.tmp", "metadata:ignored"],
  ]);
  assert.equal(views.continuedPatchBefore, ordinary);
  assert.deepEqual([...views.continuedPatchBefore.keys()], ["tracked.js", ".env"]);
  const protectedViews = await preAgentFileSnapshots(runtime, "/repo/worktree", { continued: true, manifestProtected: true, signal });
  assert.equal(protectedViews.beforeFiles.size, 0);
  assert.equal(protectedViews.continuedPatchBefore, ordinary);
  assert.deepEqual(calls[1].options, { includeIgnored: false, signal });
});

test("pre-spawn skips dry runs and keeps the ordinary checkout's snapshot options", async () => {
  for (const options of [{ dryRun: true, continued: true }, { manifestProtected: true }]) {
    assert.deepEqual(await preAgentFileSnapshots({}, "/repo", options), { beforeFiles: new Map(), continuedPatchBefore: null });
  }
  const beforeFiles = new Map([["source", "hash"]]);
  const signal = new AbortController().signal;
  const runtime = { gitChangedFileSnapshot: async (cwd, options) => {
    assert.equal(cwd, "/repo");
    assert.deepEqual(options, { includeIgnored: false, signal });
    return beforeFiles;
  } };
  assert.deepEqual(await preAgentFileSnapshots(runtime, "/repo", { includeIgnored: false, signal }),
    { beforeFiles, continuedPatchBefore: null });
});

async function withSnapshotFixture(run) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(path.join(temp, "snapshot-io-test-"));
  assert.equal(path.dirname(await realpath(root)), temp);
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function snapshotRuntime(root, ordinary, { all = ordinary, concurrency = 4, limit = 64 } = {}) {
  const runtime = createFileSnapshotRuntime({
    CONFIG: {
      snapshotIoConcurrency: concurrency,
      maxSnapshotFiles: 50,
      maxIgnoredSnapshotFiles: 16,
      maxSnapshotFileBytes: 32,
      maxSnapshotTotalBytes: limit,
    },
    gitChangedFileLists: async () => ({ ordinary, all }),
  });
  runtime.INTEGRATION_WORKTREE_RULES.set(root, Promise.resolve({ execBit: false, symlinks: false }));
  return runtime;
}

test("snapshot fingerprints and key order match at concurrency 1, 4 and 16", () =>
  withSnapshotFixture(async root => {
    const ordinary = ["z.bin", ".env", "missing.txt", "a.txt", "z.bin"];
    const all = [...ordinary, "build/asset.txt", "ignore.txt"];
    await Promise.all([
      writeFile(path.join(root, "z.bin"), Buffer.from([255, 0, 13, 10])),
      writeFile(path.join(root, ".env"), "SYNTHETIC_PROTECTED_MARKER"),
      writeFile(path.join(root, "a.txt"), "alpha\r\n"),
      writeFile(path.join(root, "ignore.txt"), "SYNTHETIC_IGNORED_MARKER"),
    ]);
    const exactPaths = ordinary.filter(file => file !== ".env");
    const snapshots = async concurrency => {
      const runtime = snapshotRuntime(root, ordinary, { all, concurrency });
      const exact = await runtime.exactIntegrationFileSnapshot(root, exactPaths);
      const changed = await runtime.gitChangedFileSnapshotParts(root);
      return { exact: [...exact], ordinary: [...changed.ordinary], ignored: [...changed.ignored] };
    };

    const serial = await snapshots(1);
    assert.deepEqual(serial.exact.map(([file]) => file), ["z.bin", "missing.txt", "a.txt"]);
    assert.deepEqual(serial.ordinary.map(([file]) => file), ["z.bin", ".env", "missing.txt", "a.txt"]);
    assert.equal(serial.exact[1][1], "missing");
    assert.match(serial.ordinary[1][1], /^metadata:/);
    assert.deepEqual(serial.ignored.map(([file]) => file), ["build/", "ignore.txt"]);
    assert.match(serial.ignored[0][1], /^group:1:/);
    assert.match(serial.ignored[1][1], /^metadata:/);
    assert.deepEqual(await snapshots(4), serial);
    assert.deepEqual(await snapshots(16), serial);
  }));

test("the changed snapshot keeps protected and ignored paths out of content reads", () =>
  withSnapshotFixture(async root => {
    const ordinary = [".env", "normal.txt", "large.dat"];
    const all = [...ordinary, "ignored.txt"];
    await Promise.all(ordinary.concat("ignored.txt").map(file =>
      writeFile(path.join(root, file), file === "large.dat" ? "x".repeat(33) : "payload"),
    ));
    const originalOpen = fs.open;
    const opened = [];
    fs.open = (file, ...args) => {
      opened.push(path.basename(file));
      return originalOpen(file, ...args);
    };
    syncBuiltinESMExports();
    try {
      const runtime = snapshotRuntime(root, ordinary, { all });
      const snapshot = await runtime.gitChangedFileSnapshotParts(root);
      assert.deepEqual(opened, ["normal.txt"]);
      assert.match(snapshot.ordinary.get(".env"), /^metadata:/);
      assert.match(snapshot.ordinary.get("large.dat"), /^metadata:/);
      assert.match(snapshot.ignored.get("ignored.txt"), /^metadata:/);
    } finally {
      fs.open = originalOpen;
      syncBuiltinESMExports();
    }
  }));

test("snapshot aggregate byte admission follows path order before opening files", () =>
  withSnapshotFixture(async root => {
    const files = ["a.txt", "b.txt"];
    await Promise.all(files.map(file => writeFile(path.join(root, file), "abc")));
    const originalOpen = fs.open;
    const opened = [];
    fs.open = (file, ...args) => {
      opened.push(path.basename(file));
      return originalOpen(file, ...args);
    };
    syncBuiltinESMExports();
    try {
      const runtime = snapshotRuntime(root, files, { limit: 3 });
      const limitError = { errorType: "snapshot_safety_limit_exceeded", message: /MAX_SNAPSHOT_TOTAL_BYTES=3/ };
      await assert.rejects(runtime.exactIntegrationFileSnapshot(root, files), limitError);
      assert.deepEqual(opened.splice(0), ["a.txt"]);
      await assert.rejects(runtime.gitChangedFileSnapshotParts(root), limitError);
      assert.deepEqual(opened, ["a.txt"]);
    } finally {
      fs.open = originalOpen;
      syncBuiltinESMExports();
    }
  }));

test("concurrent snapshots share their metadata window and abort before starting another", () =>
  withSnapshotFixture(async root => {
    const files = Array.from({ length: 32 }, (_, index) => "missing-" + index);
    const originalLstat = fs.lstat;
    const release = Promise.withResolvers();
    const firstStarted = Promise.withResolvers();
    const controller = new AbortController();
    const started = [];
    let cancelled;
    let other;
    fs.lstat = async (target, options) => {
      started.push(path.basename(target));
      firstStarted.resolve();
      await release.promise;
      return originalLstat(target, options);
    };
    syncBuiltinESMExports();
    try {
      const runtime = snapshotRuntime(root, files, { concurrency: 16 });
      cancelled = runtime.exactIntegrationFileSnapshot(root, files, { signal: controller.signal });
      other = runtime.exactIntegrationFileSnapshot(root, ["other-missing"]);
      const rejected = assert.rejects(cancelled, { name: "AbortError" });
      await firstStarted.promise;
      await setImmediate();
      assert.deepEqual(started, files.slice(0, 16));
      controller.abort();
      await setImmediate();
      assert.deepEqual(started, files.slice(0, 16));
      release.resolve();
      await rejected;
      assert.deepEqual([...(await other)], [["other-missing", "missing"]]);
      assert.deepEqual(started, [...files.slice(0, 16), "other-missing"]);
    } finally {
      release.resolve();
      await Promise.allSettled([cancelled, other]);
      fs.lstat = originalLstat;
      syncBuiltinESMExports();
    }
  }));


for (const [failureIndex, code] of [[0, "EPERM"], [2, "EMFILE"], [4, "EPERM"]]) {
  test(`snapshot closes all started reads when path ${failureIndex + 1} reports ${code}`, () =>
    withSnapshotFixture(async root => {
      const files = Array.from({ length: 5 }, (_, index) => "file-" + index);
      await Promise.all(files.map(file => writeFile(path.join(root, file), "abc")));
      const originalOpen = fs.open;
      const opened = new Set();
      const live = new Set();
      fs.open = async (target, ...args) => {
        const name = path.basename(target);
        opened.add(name);
        if (name === files[failureIndex]) throw Object.assign(new Error("Fixture open failure"), { code });
        const handle = await originalOpen(target, ...args);
        const close = handle.close.bind(handle);
        live.add(handle);
        handle.close = async () => {
          try {
            await close();
          } finally {
            live.delete(handle);
          }
        };
        return handle;
      };
      syncBuiltinESMExports();
      try {
        const runtime = snapshotRuntime(root, files, { concurrency: 2 });
        await assert.rejects(runtime.gitChangedFileSnapshotParts(root), { code });
        assert.equal(live.size, 0);
        const allowed = new Set(files.slice(0, Math.ceil((failureIndex + 1) / 2) * 2));
        assert.deepEqual([...opened].filter(file => !allowed.has(file)), []);
      } finally {
        fs.open = originalOpen;
        syncBuiltinESMExports();
      }
    }));
}

test("a growing snapshot file is refused without reading bytes beyond its reservation", () =>
  withSnapshotFixture(async root => {
    const file = path.join(root, "regular.txt");
    await writeFile(file, "data");
    const originalOpen = fs.open;
    let bytesRead = 0;
    fs.open = async (target, ...args) => {
      const handle = await originalOpen(target, ...args);
      const read = handle.read.bind(handle);
      handle.read = async (...readArgs) => {
        const result = await read(...readArgs);
        bytesRead += result.bytesRead;
        await fs.appendFile(file, "more");
        return result;
      };
      return handle;
    };
    syncBuiltinESMExports();
    try {
      const runtime = snapshotRuntime(root, [], { limit: 4 });
      await assert.rejects(runtime.exactIntegrationFileSnapshot(root, ["regular.txt"]), /changed during collection/);
      assert.equal(bytesRead, 4);
    } finally {
      fs.open = originalOpen;
      syncBuiltinESMExports();
    }
  }));


test("linked entries keep link markers in exact snapshots and metadata in changed snapshots", t =>
  withSnapshotFixture(async root => {
    await writeFile(path.join(root, "regular.txt"), "file content");
    try {
      await fs.symlink("regular.txt", path.join(root, "link.txt"), "file");
    } catch (error) {
      if (process.platform !== "win32" || error.code !== "EPERM") throw error;
      t.skip("This Windows account cannot create a file symlink");
      return;
    }
    const files = ["link.txt", "regular.txt"];
    const runtime = snapshotRuntime(root, files);
    const exact = await runtime.exactIntegrationFileSnapshot(root, files);
    assert.deepEqual([...exact.keys()], files);
    assert.equal(exact.get("link.txt"), "link:regular.txt");
    const { ordinary } = await runtime.gitChangedFileSnapshotParts(root);
    assert.match(ordinary.get("link.txt"), /^metadata:.*:link$/);
  }));


test("a snapshot is refused when a known file disappears before its content is opened", () =>
  withSnapshotFixture(async root => {
    const file = path.join(root, "regular.txt");
    await writeFile(file, "data");
    const originalOpen = fs.open;
    fs.open = async (target, ...args) => {
      if (target === file) await rm(file);
      return originalOpen(target, ...args);
    };
    syncBuiltinESMExports();
    try {
      const runtime = snapshotRuntime(root, ["regular.txt"]);
      await assert.rejects(runtime.gitChangedFileSnapshotParts(root), { code: "ENOENT" });
    } finally {
      fs.open = originalOpen;
      syncBuiltinESMExports();
    }
  }));


test("cancelling a queued snapshot releases the next window before unrelated reads finish", () =>
  withSnapshotFixture(async root => {
    const heldFiles = Array.from({ length: 12 }, (_, index) => "held-" + index);
    const queuedFiles = Array.from({ length: 16 }, (_, index) => "queued-" + index);
    const tailFiles = Array.from({ length: 4 }, (_, index) => "tail-" + index);
    const originalLstat = fs.lstat;
    const heldStarted = Promise.withResolvers();
    const releaseHeld = Promise.withResolvers();
    const controller = new AbortController();
    const started = [];
    let cancelledError;
    let held;
    let queued;
    let tail;

    fs.lstat = async (target, options) => {
      const file = path.basename(target);
      started.push(file);
      if (heldFiles.includes(file)) {
        heldStarted.resolve();
        await releaseHeld.promise;
      }
      return originalLstat(target, options);
    };
    syncBuiltinESMExports();
    try {
      const runtime = snapshotRuntime(root, [], { concurrency: 16 });
      held = runtime.exactIntegrationFileSnapshot(root, heldFiles);
      await heldStarted.promise;
      queued = runtime.exactIntegrationFileSnapshot(root, queuedFiles, { signal: controller.signal });
      queued.catch(error => { cancelledError = error; });
      tail = runtime.exactIntegrationFileSnapshot(root, tailFiles);
      await setImmediate();
      assert.deepEqual(started, heldFiles);

      controller.abort();
      await setImmediate();
      assert.equal(cancelledError, controller.signal.reason);
      assert.deepEqual(started, [...heldFiles, ...tailFiles]);
    } finally {
      releaseHeld.resolve();
      await Promise.allSettled([held, queued, tail]);
      fs.lstat = originalLstat;
      syncBuiltinESMExports();
    }
  }));
