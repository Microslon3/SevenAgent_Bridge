import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const relay = fileURLToPath(new URL("../skills/bridge-standalone-opencode/scripts/relay.mjs", import.meta.url));

async function fixture(t, version = "2.2.2") {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "standalone OpenCode ")));
  t.after(() => rm(root, { force: true, recursive: true }));
  const bin = path.join(root, "npm bin");
  const entry = path.join(bin, "node_modules", "opencode-ai", "bin", "opencode.js");
  const cwd = path.join(root, "working directory");
  const calls = path.join(root, "calls.jsonl");
  await mkdir(path.dirname(entry), { recursive: true });
  await mkdir(cwd);
  const script = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ stage: process.argv[2], keys: Object.keys(process.env) }) + "\\n");
if (process.argv[2] === "--version") {
  console.log("opencode v${version}");
} else {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  console.log(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2),
    keys: Object.keys(process.env), input: Buffer.concat(chunks).toString("utf8") }));
}
`;
  // The fake emits names of forwarded variables and never prints their values.
  await writeFile(entry, `// Node ESM fixture\n${script.slice(script.indexOf("\n") + 1)}`);
  await writeFile(path.join(path.dirname(entry), "package.json"), '{"type":"module"}');
  if (process.platform === "win32") {
    await writeFile(path.join(bin, "opencode.cmd"), [
      "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
      'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"',
      '  SET PATHEXT=%PATHEXT:;.JS;=;%', ")", "",
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\opencode-ai\\bin\\opencode.js" %*', "",
    ].join("\r\n"));
  } else {
    const command = path.join(bin, "opencode");
    await writeFile(command, script);
    await chmod(command, 0o755);
  }
  const env = {
    PATH: [bin, path.dirname(process.execPath)].join(path.delimiter),
    HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root,
    SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
    ComSpec: path.join(root, "missing-shell.exe"),
    FOREIGN_SERVICE_TOKEN: "fixture-unrelated", OPENAI_API_KEY: "fixture-selected",
  };
  const input = "-private standalone briefing\nКириллица  \n";
  const run = (args, extraEnv) => spawnSync(process.execPath, [relay, "--cd", cwd, ...args], {
    cwd: root, env: { ...env, ...extraEnv }, input, encoding: "utf8", windowsHide: true, timeout: 25_000,
  });
  return { cwd, input, run, calls };
}

test("the standalone relay runs a fresh OpenCode plan through a standard platform launcher", async t => {
  const { cwd, input, run } = await fixture(t);
  const result = run(["--model", "openai/gpt-fixture", "--read-only"]);
  assert.equal(result.status, 0, result.stderr);
  const worker = JSON.parse(result.stdout);
  assert.equal(path.resolve(worker.cwd), path.resolve(cwd));
  assert.deepEqual(worker.args, ["run", "--standalone", "--format", "json", "--agent", "plan", "--model", "openai/gpt-fixture"]);
  assert.equal(worker.input, input);
  for (const key of ["OPENAI_API_KEY", "FOREIGN_SERVICE_TOKEN", "COMSPEC"]) {
    assert.ok(!worker.keys.some(candidate => candidate.toUpperCase() === key));
  }
});

test("a resumed standalone session receives only the explicitly selected provider key", async t => {
  const { run, calls } = await fixture(t);
  const result = run(["--agent", "review-1", "--model", "openai/gpt-fixture", "--session", "ses_fixture123"], {
    BRIDGE_STANDALONE_OPENCODE_KEY: "openai:OPENAI_API_KEY",
  });
  assert.equal(result.status, 0, result.stderr);
  const worker = JSON.parse(result.stdout);
  assert.deepEqual(worker.args.slice(4), ["--agent", "review-1", "--model", "openai/gpt-fixture", "--session", "ses_fixture123"]);
  assert.ok(worker.keys.includes("OPENAI_API_KEY"));
  assert.ok(!worker.keys.includes("FOREIGN_SERVICE_TOKEN"));
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-(selected|unrelated)/);
  const [probe, execution] = (await readFile(calls, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(probe.stage, "--version");
  assert.ok(!probe.keys.includes("OPENAI_API_KEY"));
  assert.equal(execution.stage, "run");
});

test("the standalone relay delivers a briefing file through V1 stdin", async t => {
  const { cwd, input, run } = await fixture(t, "1.18.32");
  const brief = path.join(cwd, "new task.txt");
  await writeFile(brief, input, "utf8");
  const result = run(["--brief", brief]);
  assert.equal(result.status, 0, result.stderr);
  const worker = JSON.parse(result.stdout);
  assert.deepEqual(worker.args, ["run", "--format", "json", "--agent", "plan"]);
  assert.equal(worker.input, input);
});

test("invalid standalone options and a different provider's key are refused before launch", async t => {
  const { run, calls } = await fixture(t);
  for (const [args, extraEnv, diagnostic] of [
    [["--model", "invalid model"], {}, /model must be/],
    [["--agent", "invalid agent"], {}, /agent must be/],
    [["--session", "invalid session"], {}, /session must be/],
    [["--read-only", "--agent", "build"], {}, /read-only/],
    [["--model", "openai/gpt-fixture"], { BRIDGE_STANDALONE_OPENCODE_KEY: "fixture:FOREIGN_SERVICE_TOKEN" }, /provider does not match/],
  ]) {
    const result = run(args, extraEnv);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, diagnostic);
  }
  await assert.rejects(readFile(calls, "utf8"), { code: "ENOENT" });
});
