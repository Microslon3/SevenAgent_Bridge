import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { getTrustedGitExecutable } from "../../lib/git-executable.js";
import { DEFAULT_FORBIDDEN_EDIT_PATHS } from "../../lib/scope-contract.js";
import { normalizeFilesystemCase } from "../../lib/paths.js";
import { digest } from "./metrics.js";

export const exec = promisify(execFile);
const windows = process.platform === "win32";

function systemEnv() {
  const names = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|PSMODULEPATH|PROCESSOR_ARCHITECTURE)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => names.test(key)));
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === "path") || "PATH";
  env[pathKey] = [path.dirname(process.execPath), env[pathKey]].filter(Boolean).join(path.delimiter);
  return env;
}

export async function makeFixture(settings) {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), "bb-"));
  const home = path.join(root, "home");
  const temp = path.join(root, "tmp");
  const repo = path.join(root, "repo");
  const historyRepo = path.join(root, "history");
  const mock = path.join(root, "mock");
  const state = path.join(root, "state");
  try {
    await Promise.all([home, temp, repo, historyRepo, mock, state].map(directory => mkdir(directory)));
    const gitPath = getTrustedGitExecutable();
    const env = { ...systemEnv(), HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
      XDG_CONFIG_HOME: path.join(home, "config"), XDG_DATA_HOME: path.join(home, "data"),
      XDG_STATE_HOME: path.join(home, "state"), XDG_CACHE_HOME: path.join(home, "cache"),
      CODEX_HOME: path.join(home, "codex"), TEMP: temp, TMP: temp, TMPDIR: temp,
      GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Bridge Benchmark", GIT_AUTHOR_EMAIL: "benchmark@example.invalid",
      GIT_COMMITTER_NAME: "Bridge Benchmark", GIT_COMMITTER_EMAIL: "benchmark@example.invalid",
      GIT_AUTHOR_DATE: "2025-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2025-01-01T00:00:00Z",
      CODEX_OPENCODE_GIT_EXECUTABLE: gitPath, CODEX_OPENCODE_STATE_DIR: state,
      CODEX_OPENCODE_SYNC_MANAGED_RUNTIME: "false", CODEX_OPENCODE_ALLOW_EXTERNAL_PLUGINS: "false",
      CODEX_OPENCODE_LOG_LEVEL: "off", CODEX_OPENCODE_OPS_LOG: "off", CODEX_OPENCODE_OPENCODE_LOG_PATH: "off",
      CODEX_OPENCODE_WORKTREE_MODE: "write", CODEX_OPENCODE_WORKTREE_ROOT: "global", CODEX_OPENCODE_WORKTREE_CLEANUP: "never",
      CODEX_OPENCODE_RETAINED_WORKTREE_MAX_COUNT: "310",
      CODEX_OPENCODE_QUEUE_MODE: "sqlite", CODEX_OPENCODE_QUEUE_PARALLEL_LIMIT: "1", CODEX_OPENCODE_PROVIDER_CONCURRENCY_LIMIT: "2",
      CODEX_OPENCODE_QUEUE_BLOCKED_POLL_MS: "80", CODEX_OPENCODE_ATTESTATION_TIMEOUT_MS: "20000",
    };
    const gitAt = (cwd, ...args) => exec(gitPath, args, { cwd, env, windowsHide: true, timeout: 30000 }).then(result => result.stdout.trim());
    const git = (...args) => gitAt(repo, ...args);
    await writeFile(env.GIT_CONFIG_GLOBAL, "");
    const agents = path.join(env.XDG_CONFIG_HOME, "opencode", "agents");
    await mkdir(agents, { recursive: true });
    for (const agent of ["reviewer", "builder"]) {
      await writeFile(path.join(agents, agent + ".md"),
        "---\nmode: primary\nmodel: benchmark/fake-model\nvariant: high\ntemperature: 0\n---\nOffline benchmark worker\n");
    }
    const readText = JSON.stringify({ fixture: settings.seed, values: Array.from({ length: 256 }, (_, i) => (settings.seed + i * 31) % 65521) }) + "\n";
    await Promise.all([writeFile(path.join(repo, "read.txt"), readText),
      writeFile(path.join(repo, "private.txt"), "BENCH_CONFIDENTIAL_FIXTURE_CONTENT\n"),
      writeFile(path.join(mock, "fixture.json"), JSON.stringify({ ...settings, forbiddenEdits: DEFAULT_FORBIDDEN_EDIT_PATHS }))]);
    if (settings.scenarios.includes("write")) {
      await Promise.all(Array.from({ length: 1 + settings.warmup + settings.samples }, (_, index) =>
        writeFile(path.join(repo, "write-" + index + ".txt"), "base\n")));
    }
    await copyFile(fileURLToPath(new URL("fake-opencode.cjs", import.meta.url)), path.join(mock, "fake-opencode.cjs"));

    const fakePath = path.join(mock, windows ? "opencode.exe" : "opencode");
    if (windows) {
      await exec("rustc", ["--edition=2021", fileURLToPath(new URL("windows-launcher.rs", import.meta.url)), "-O", "-o", fakePath], {
        env: { ...process.env, BRIDGE_BENCH_NODE: process.execPath }, timeout: 60000, windowsHide: true,
      });
    } else {
      const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
      await writeFile(fakePath, "#!/bin/sh\nexec " + quote(process.execPath) + " " + quote(path.join(mock, "fake-opencode.cjs")) + ' "$@"\n', { mode: 0o700 });
    }
    env.CODEX_OPENCODE_EXECUTABLE = fakePath;
    await git("init", "--quiet", "--template=");
    await git("config", "core.autocrlf", "false");
    await git("add", "--", ".");
    await git("commit", "--quiet", "-m", "Offline benchmark fixture");
    await gitAt(historyRepo, "init", "--quiet", "--template=");
    await gitAt(historyRepo, "commit", "--quiet", "--allow-empty", "-m", "Offline benchmark history");
    return { root, repo, historyRepo, mock, state, env, git, gitAt, gitVersion: await git("--version"),
      readHash: digest(readText), readBytes: Buffer.byteLength(readText), writeHash: digest("fixture edit " + settings.seed + "\n") };
  } catch (error) {
    await disposeFixture({ root });
    throw error;
  }
}

export function disposeFixture({ root }) {
  // The root comes only from this module's mkdtemp, and all Bridge clients are closed first.
  return rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export async function seedHistory(fixture, count) {
  const folder = path.join(fixture.state, "projects");
  const project = await realpath(fixture.historyRepo);
  const key = digest(normalizeFilesystemCase(project, project)).slice(0, 24);
  // Open the database created by the public tool in profile(), never make a substitute database.
  const file = await realpath(path.join(folder, key + ".sqlite"));
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const insert = db.prepare("INSERT INTO opencode_jobs (job_id,cwd,status,agent,mode,created_at,finished_at,record_json) VALUES (?,?,'completed','reviewer','read',?,?,?)");
    db.exec("BEGIN IMMEDIATE");
    const now = Date.now();
    for (let i = 0; i < count; i++) {
      const timestamp = new Date(now - 1000 - count + i).toISOString();
      const jobId = "bench-history-" + String(i).padStart(6, "0");
      insert.run(jobId, fixture.historyRepo, timestamp, timestamp,
        JSON.stringify({ jobId, cwd: fixture.historyRepo, status: "completed", agent: "reviewer", mode: "read",
          createdAt: timestamp, finishedAt: timestamp, durationMs: i % 19 }));
    }
    db.exec("COMMIT");
  } finally { db.close(); }
}
