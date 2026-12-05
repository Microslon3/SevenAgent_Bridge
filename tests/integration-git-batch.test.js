import "./test-env.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readGitObjectFingerprints } from "../lib/integration-git-batch.js";

const oid = "a".repeat(40);
const otherOid = "b".repeat(40);
const bytes = Buffer.from([0xff, 0, 0x0d, 0x0a, 0xe2, 0x82, 0xac]);
const checksum = createHash("sha256").update(bytes).digest("hex");

function fixture({ metadata = `${oid} blob ${bytes.length}\n`, contents = Buffer.concat([
  Buffer.from(`${oid} blob ${bytes.length}\n`), bytes, Buffer.from("\n"),
]), crash = false, hang = false, abort, denyContents = false, timeoutMs = 5000, batchTimeoutMs,
  ids = [oid], frameDelayMs = 0 } = {}) {
  const phases = [];
  const children = [];
  const admitted = [];
  const controller = new AbortController();
  const read = ({ entries = [{ file: "a", objectId: oid, needsLinkText: true }], maxFileBytes = 20, maxTotalBytes = 20 } = {}) =>
    readGitObjectFingerprints({
      cwd: process.cwd(), gitEnv: {}, format: "sha1", entries, maxFileBytes, maxTotalBytes,
      signal: controller.signal, timeoutMs, batchTimeoutMs,
      admit: async (args) => {
        admitted.push(args[1]);
        return { ok: !(denyContents && args[1] === "--batch"), error: "Fixture Git admission refused." };
      },
      trustedArgs: args => args,
      trustedEnv: () => ({}),
      launch: (_, args, options) => {
        phases.push(args[1]);
        const contentPhase = args[1] === "--batch";
        const frames = [contentPhase ? contents : metadata].flat().map(frame => Buffer.from(frame).toString("base64"));
        const code = `
          const frames = JSON.parse(process.argv[1]);
          let arrived = "";
          process.stdin.setEncoding("utf8");
          process.stdin.on("data", chunk => { arrived += chunk; });
          process.stdin.on("end", async () => {
            if (arrived !== process.argv[2]) process.exit(44);
            if (process.argv[3] === "hang") { setInterval(() => {}, 4000); return; }
            for (const frame of frames) {
              const output = Buffer.from(frame, "base64");
              if (Number(process.argv[4])) await new Promise(resolve => setTimeout(resolve, Number(process.argv[4])));
              for (let offset = 0; offset < output.length; offset++) {
                await new Promise(resolve => process.stdout.write(output.subarray(offset, offset + 1), resolve));
              }
            }
            if (process.argv[3] === "crash") process.exit(12);
          });
        `;
        const child = spawn(process.execPath, ["-e", code, JSON.stringify(frames), `${ids.join("\n")}\n`,
          contentPhase && hang ? "hang" : contentPhase && crash ? "crash" : "normal", String(frameDelayMs)], options);
        const history = { closed: false };
        child.once("close", () => { history.closed = true; });
        children.push(history);
        if (contentPhase && abort) child.once("spawn", () => controller.abort());
        return child;
      },
    });
  return { read, phases, admitted, children };
}

test("deduplicates exact object IDs and fingerprints binary bytes across pipe chunks", async () => {
  const f = fixture();
  const result = await f.read({ entries: [
    { file: "a", objectId: oid, needsLinkText: true },
    { file: "b", objectId: oid },
  ] });
  assert.deepEqual(result, new Map([[oid, { sha256: checksum, linkText: bytes.toString("utf8") }]]));
  assert.deepEqual(f.phases, ["--batch-check", "--batch"]);
  assert.deepEqual(f.admitted, f.phases);
  assert.ok(f.children.every(child => child.closed));
});

test("validates the full per-path budget before requesting body bytes", async () => {
  const f = fixture();
  await assert.rejects(() => f.read({ maxTotalBytes: 10, entries: [{ file: "a", objectId: oid }, { file: "b", objectId: oid }] }),
    { errorType: "snapshot_safety_limit_exceeded" });
  assert.deepEqual(f.phases, ["--batch-check"]);
  const single = fixture();
  await assert.rejects(() => single.read({ maxFileBytes: 5 }), { errorType: "snapshot_safety_limit_exceeded" });
  assert.deepEqual(single.phases, ["--batch-check"]);
});

test("rechecks Git admission before starting the content reader", async () => {
  const f = fixture({ denyContents: true });
  await assert.rejects(() => f.read(), /admission refused/);
  assert.deepEqual(f.admitted, ["--batch-check", "--batch"]);
  assert.deepEqual(f.phases, ["--batch-check"]);
});

test("each completed response renews the watchdog within the absolute phase budget", async () => {
  const ids = [oid, otherOid];
  const meta = ids.map(id => `${id} blob ${bytes.length}\n`);
  const f = fixture({ ids, metadata: meta, contents: meta.map(header => Buffer.concat([Buffer.from(header), bytes, Buffer.from("\n")])),
    frameDelayMs: 1400, timeoutMs: 2500, batchTimeoutMs: 10_000 });
  const result = await f.read({ entries: ids.map(objectId => ({ file: objectId, objectId })) });
  assert.deepEqual([...result.values()].map(entry => entry.sha256), [checksum, checksum]);
  assert.ok(f.children.every(child => child.closed));
});

test("a whole phase has a deadline even while object responses are progressing", async () => {
  const ids = [oid, otherOid];
  const f = fixture({ ids, metadata: ids.map(id => `${id} blob ${bytes.length}\n`),
    frameDelayMs: 200, timeoutMs: 5000, batchTimeoutMs: 350 });
  await assert.rejects(() => f.read({ entries: ids.map(objectId => ({ file: objectId, objectId })) }), /timed out/);
  assert.deepEqual(f.phases, ["--batch-check"]);
  assert.ok(f.children.every(child => child.closed));
});

test("rejects malformed, mismatched and partial evidence and reaps each child", async () => {
  for (const options of [
    { metadata: `${oid} missing\n` }, { metadata: `${otherOid} blob 7\n` },
    { metadata: `${oid} tree 7\n` }, { metadata: `${oid} blob -1\n` },
    { metadata: `${oid} blob 9007199254740992\n` }, { metadata: "a".repeat(200) },
    { metadata: `${oid} blob 7\n${oid} blob 7\n` },
    { contents: Buffer.concat([Buffer.from(`${oid} blob 7\n`), bytes]) },
    { contents: Buffer.from(`${oid} blob 8\nabcdefg\n`) },
    { contents: Buffer.concat([Buffer.from(`${oid} blob 7\n`), bytes, Buffer.from("\nextra")]) },
    { crash: true }, { hang: true, timeoutMs: 1200 }, { abort: true },
  ]) {
    const f = fixture(options);
    await assert.rejects(() => f.read());
    assert.ok(f.children.every(child => child.closed), "failure waits for child close");
  }
});

test("trusted Git batch and legacy simulation give identical SHA-1 and SHA-256 snapshots", async t => {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), "bridge-batch-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
  process.argv.push("--self-test");
  process.env.CODEX_OPENCODE_STATE_DIR = path.join(root, "state");
  process.env.GIT_CONFIG_GLOBAL = path.join(root, "fixture.gitconfig");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  await writeFile(process.env.GIT_CONFIG_GLOBAL, "");
  const { __selfTest: { internals: I } } = await import("../server.js");
  const git = async (cwd, args, extra) => {
    const result = await I.runCommand("git", args, cwd, 15_000, I.buildValidationEnv(), extra);
    assert.equal(result.exitCode, 0, String(result.stderr));
    return result.stdout;
  };
  for (const format of ["sha1", "sha256"]) {
    for (const symlinks of [true, false]) {
      const cwd = path.join(root, `${format}-${symlinks}`);
      await mkdir(cwd);
      await git(cwd, ["init", "-q", `--object-format=${format}`]);
      await git(cwd, ["config", "core.autocrlf", "false"]);
      await git(cwd, ["config", "core.filemode", "true"]);
      await git(cwd, ["config", "core.symlinks", String(symlinks)]);
      const before = Buffer.from("before\n");
      await writeFile(path.join(cwd, "removed.txt"), before);
      await git(cwd, ["add", "removed.txt"]);
      await git(cwd, ["-c", "user.name=Batch test", "-c", "user.email=batch@example.invalid", "commit", "-qm", "base"]);
      const targetHead = (await git(cwd, ["rev-parse", "HEAD"])).trim();
      const binaryId = (await git(cwd, ["hash-object", "-w", "--stdin"], { input: bytes })).trim();
      const linkId = (await git(cwd, ["hash-object", "-w", "--stdin"], { input: Buffer.from("copy.bin") })).trim();
      await git(cwd, ["update-index", "--add", "--cacheinfo", `100755,${binaryId},run.bin`]);
      await git(cwd, ["update-index", "--add", "--cacheinfo", `100644,${binaryId},copy.bin`]);
      await git(cwd, ["update-index", "--add", "--cacheinfo", `120000,${linkId},link`]);
      await git(cwd, ["update-index", "--force-remove", "removed.txt"]);
      const patchFile = path.join(root, `${format}-${symlinks}.patch`);
      await writeFile(patchFile, await git(cwd, ["diff", "--cached", "--binary", "--full-index", targetHead, "--"], { encoding: "buffer" }));
      const files = ["run.bin", "removed.txt", "copy.bin", "link"];
      const actualIndex = await readFile(path.join(cwd, ".git", "index"));
      const legacy = await I.simulateIntegrationPatchSnapshot({ cwd, targetHead, patchFile, files, objectReader: "legacy" });
      assert.equal(legacy.ok, true, JSON.stringify(legacy));
      const batch = await I.simulateIntegrationPatchSnapshot({ cwd, targetHead, patchFile, files });
      assert.deepEqual(batch, legacy);
      assert.deepEqual([...batch.snapshot], [...legacy.snapshot]);
      assert.deepEqual([...batch.indexSnapshot], [...legacy.indexSnapshot]);
      assert.equal(batch.snapshot.get("removed.txt"), "missing");
      assert.equal(batch.snapshot.get("copy.bin"), `file:0:${checksum}`);
      assert.equal(batch.snapshot.get("run.bin"), `file:${process.platform === "win32" ? 0 : 0o111}:${checksum}`);
      assert.equal(batch.snapshot.get("link"), symlinks ? "link:copy.bin"
        : `file:0:${createHash("sha256").update("copy.bin").digest("hex")}`);
      assert.deepEqual(await readFile(path.join(cwd, ".git", "index")), actualIndex);
      assert.deepEqual(await readFile(path.join(cwd, "removed.txt")), before);
    }
  }
});
