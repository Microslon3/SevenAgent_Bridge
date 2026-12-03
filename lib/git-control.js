// Shared Git runtime and repository control admission. Importing this module never
// starts Bridge, opens a queue or writes repository state.
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getTrustedGitExecutable } from "./git-executable.js";
import { redactSensitiveText } from "./redaction.js";

const execFileAsync = promisify(execFile);
const CLI_DISABLED_GIT_HOOKS_PATH = path.join(tmpdir(), `bridge-disabled-hooks-${randomBytes(16).toString("hex")}`);
const GIT_BASE_ENV_KEYS = new Set([
  "APPDATA", "HOME", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "LANG", "LC_ALL", "LC_CTYPE",
  "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "USERPROFILE", "XDG_CONFIG_HOME",
]);

function gitBaseEnvironment(sourceEnv) {
  return Object.fromEntries(Object.entries(sourceEnv).filter(([key]) =>
    GIT_BASE_ENV_KEYS.has(process.platform === "win32" ? key.toUpperCase() : key)));
}

export function gitOutputPath(output) {
  // Git prints a single path followed by a line terminator. On POSIX a CR
  // immediately before that LF can belong to the filename, as can interior LFs.
  return String(output).replace(process.platform === "win32" ? /\r?\n$/ : /\n$/, "");
}

const MAX_CONTROL_FILE_BYTES = 4 * 1024 * 1024;

export async function readGitControlFile(filePath, remainingBytes = MAX_CONTROL_FILE_BYTES) {
  // O_NONBLOCK prevents a FIFO substituted before open from holding a libuv
  // worker indefinitely. Check and read the same opened descriptor.
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NONBLOCK || 0));
  try {
    const details = await handle.stat();
    const size = details.size;
    if (!details.isFile() || size > Math.min(remainingBytes, MAX_CONTROL_FILE_BYTES)) {
      throw new Error("Git control files must be regular files within the inspection byte limits.");
    }
    const buffer = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== size) throw new Error("A Git control file changed size during inspection.");
    return buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

const GITLINK_MODE = Buffer.from("\x00160000 ");

// ls-files --stage emits MODE OID STAGE<TAB>PATH<NUL>. Match the start of
// each record, retaining at most seven bytes between chunks. This stays bounded
// regardless of index size and the byte contents of repository paths.
export function gitIndexHasGitlinks(gitDir, env, { spawnProcess = spawn, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    // The only pathspec is our constant root selector. Without it Git can silently
    // filter the listing to .git/ when core.worktree or GIT_WORK_TREE is explicit.
    const child = spawnProcess(getTrustedGitExecutable(), ["ls-files", "--no-recurse-submodules", "--stage", "-z", "--", ":/"], {
      cwd: gitDir, env: { ...env, GIT_LITERAL_PATHSPECS: "0" }, shell: false, windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"], timeout: timeoutMs, killSignal: "SIGKILL",
    });
    let tail = Buffer.from([0]);
    let found = false;
    child.stdout.on("data", chunk => {
      if (found) return;
      const bytes = Buffer.concat([tail, chunk]);
      found = bytes.includes(GITLINK_MODE);
      if (found) child.kill();
      tail = bytes.subarray(Math.max(0, bytes.length - GITLINK_MODE.length + 1));
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (!found && signal === "SIGKILL") reject(new GitInspectionError("Git index inspection timed out."));
      else if (found || code === 0) resolve(found);
      else reject(new Error("Could not inspect Git index modes."));
    });
  });
}

const TRUSTED_GIT_EXTRA_ENV_KEYS = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_WORK_TREE",
]);

// Bridge-owned Git drops the operator's system and global config (GIT_CONFIG_NOSYSTEM,
// GIT_CONFIG_GLOBAL=NUL). That also dropped Git for Windows' system core.autocrlf=true: a
// clean CRLF checkout looked modified to bridge Git after a timestamp-only change, bridge
// worktrees were checked out with LF, and the integration apply saw every CRLF target file as
// "needs update". The line-ending keys are read once with the operator's config locations,
// from the system and global levels, and handed to bridge Git as its *global* config file.
// A repository-local value (the self-test repositories and this repository set
// core.autocrlf=false) therefore still wins exactly as it does for the operator's Git; a
// `-c`/GIT_CONFIG_COUNT override would have beaten it. Only these keys with these literal
// values are carried; any other value counts as unset. core.symlinks is carried for the
// same reason: Git for Windows sets it in the system config, and it decides whether a
// 120000 entry is checked out as a symlink or as a plain file.
const USER_LINE_ENDING_GIT_CONFIG_KEYS = new Map([
  ["core.autocrlf", /^(?:true|false|input)$/],
  ["core.eol", /^(?:lf|crlf|native)$/],
  ["core.safecrlf", /^(?:true|false|warn)$/],
  ["core.symlinks", /^(?:true|false)$/],
]);
export const NULL_GIT_CONFIG_PATH = process.platform === "win32" ? "NUL" : "/dev/null";

// These reads run at import, before the transport connects, so they count against the client's
// 30 s MCP startup deadline. Two sequential 15 s reads could use all of it; the levels are now
// read together under one short bound (worst case 10 s).
const USER_GIT_CONFIG_READ_TIMEOUT_MS = 1000 * 10;

export async function readUserLineEndingGitConfig({ execFile = execFileAsync, sourceEnv = process.env, failOnLimit = false } = {}) {
  const env = gitBaseEnvironment(sourceEnv);
  // Only the literal values below are kept from these operator-level files.
  for (const key of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"]) {
    if (sourceEnv[key] !== undefined) env[key] = sourceEnv[key];
  }
  const values = new Map();
  const readLevel = async (scope) => {
    try {
      const { stdout } = await execFile(getTrustedGitExecutable(), ["config", scope, "--includes", "--get-regexp", "^core\\.(autocrlf|eol|safecrlf|symlinks)$"], {
        cwd: tmpdir(),
        shell: false,
        timeout: USER_GIT_CONFIG_READ_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
        windowsHide: true,
        env,
        killSignal: "SIGKILL",
      });
      return String(stdout || "");
    } catch (error) {
      if (failOnLimit && error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        throw new GitInspectionError("Git line-ending configuration exceeded the diagnostic output limit.");
      }
      if (failOnLimit && error?.killed) throw new GitInspectionError("Git line-ending configuration inspection timed out.");
      // Exit 1 means no key is set at that level. Treat other unsuccessful reads
      // as unavailable settings and discard their partial output.
      return "";
    }
  };
  // Later levels win, as in Git: global overrides system, whichever read finishes first.
  for (const stdout of await Promise.all(["--system", "--global"].map(readLevel))) {
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^(\S+)\s+(.+)$/.exec(line.trim());
      if (!match) continue;
      const key = match[1].toLowerCase();
      const value = match[2].trim().toLowerCase();
      if (USER_LINE_ENDING_GIT_CONFIG_KEYS.get(key)?.test(value)) values.set(key, value);
    }
  }
  return values;
}

export function sanitizedLineEndingGitConfig(values) {
  return `[core]\n${[...values].sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `\t${key.slice("core.".length)} = ${value}\n`).join("")}`;
}

// Enforced on every bridge Git process, as GIT_CONFIG_COUNT entries and as `-c` options.
// log.showSignature/gpg.* keep a repository-local gpg.program from running inside bridge
// `git log` (readOnlyHeadMove ran one); core.pager is never a repository program.
const TRUSTED_GIT_ENFORCED_CONFIG = [
  ["core.fsmonitor", "false"],
  ["core.untrackedCache", "false"],
  ["submodule.recurse", "false"],
  ["credential.helper", ""],
  ["diff.external", ""],
  // Bridge-owned Git ignores global config, so opt into long paths explicitly:
  // generated worktree roots plus repository-relative paths routinely exceed MAX_PATH.
  ...(process.platform === "win32" ? [["core.longpaths", "true"]] : []),
  ["log.showSignature", "false"],
  ["gpg.program", ""],
  ["gpg.ssh.program", ""],
  ["gpg.x509.program", ""],
  ["core.pager", "cat"],
];

function enforcedGitConfig(hooksPath) {
  return [["core.hooksPath", hooksPath], ...TRUSTED_GIT_ENFORCED_CONFIG];
}

export function buildTrustedGitEnv(extra = null, {
  sourceEnv = process.env, globalConfigPath = NULL_GIT_CONFIG_PATH, hooksPath = CLI_DISABLED_GIT_HOOKS_PATH,
} = {}) {
  const env = gitBaseEnvironment(sourceEnv);
  for (const key of TRUSTED_GIT_EXTRA_ENV_KEYS) {
    if (extra && extra[key] !== undefined) env[key] = extra[key];
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = globalConfigPath;
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_NO_LAZY_FETCH = "1";
  env.GIT_ALLOW_PROTOCOL = ""; // Bridge-owned Git never requires a repository transport.
  env.GCM_INTERACTIVE = "Never";
  // Paths the bridge passes to git are file names (app/[slug]/page.tsx), never patterns; as
  // glob pathspecs `git add -N -- app/[slug]/page.tsx` would also match app/s/page.tsx.
  env.GIT_LITERAL_PATHSPECS = "1";
  const enforced = enforcedGitConfig(hooksPath);
  enforced.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  env.GIT_CONFIG_COUNT = String(enforced.length);
  return env;
}

export function gitSubcommandIndex(args) {
  const pairedOptions = new Set(["-c", "-C", "--config-env", "--exec-path", "--git-dir", "--namespace", "--super-prefix", "--work-tree"]);
  let index = 0;
  while (index < args.length && args[index].startsWith("-")) {
    index += pairedOptions.has(args[index]) ? 2 : 1;
  }
  return index;
}

export function trustedGitArgs(args = [], hooksPath = CLI_DISABLED_GIT_HOOKS_PATH) {
  const trusted = [...args];
  const subcommandIndex = gitSubcommandIndex(args);
  if (subcommandIndex >= trusted.length) return trusted;
  const enforcedConfig = [
    ...enforcedGitConfig(hooksPath).flatMap(([key, value]) => ["-c", `${key}=${value}`]),
    "-c", "core.quotePath=false",
  ];
  trusted.splice(subcommandIndex, 0, ...enforcedConfig);
  const actualSubcommandIndex = subcommandIndex + enforcedConfig.length;
  if (trusted[actualSubcommandIndex] === "diff") {
    if (!trusted.includes("--no-ext-diff")) trusted.splice(actualSubcommandIndex + 1, 0, "--no-ext-diff");
    if (!trusted.includes("--no-textconv")) trusted.splice(actualSubcommandIndex + 1, 0, "--no-textconv");
  }
  return trusted;
}

// Discard partial output. Callers must never use incomplete Git evidence.
export async function runTrustedGit(args, cwd, timeoutMs = 15_000, extra = null, {
  execFile = execFileAsync, maxBuffer = 8 * 1024 * 1024, sourceEnv = process.env, globalConfigPath,
} = {}) {
  let executable;
  try {
    executable = getTrustedGitExecutable();
  } catch (error) {
    return { exitCode: "git_executable_unavailable", stdout: "", stderr: error.message };
  }
  try {
    const { stdout, stderr } = await execFile(executable, trustedGitArgs(args), {
      cwd, env: buildTrustedGitEnv(extra, { sourceEnv, globalConfigPath }), shell: false,
      windowsHide: true, timeout: timeoutMs, maxBuffer, killSignal: "SIGKILL",
    });
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      return { exitCode: "process_output_limit_exceeded", stdout: "", stderr: "Git exceeded the diagnostic output limit." };
    }
    if (error?.killed) return { exitCode: "timeout", stdout: "", stderr: "Git timed out." };
    if (error?.code === "ENOENT") {
      return { exitCode: "git_executable_unavailable", stdout: "", stderr: "Git executable or working directory is no longer available." };
    }
    return { exitCode: error?.code ?? 1, stdout: "", stderr: "Git could not complete the requested operation." };
  }
}

export class GitInspectionError extends Error {}

function requireGitInspectionResult(result) {
  if (result.exitCode === 0) return;
  if (result.exitCode === "git_executable_unavailable" || result.errorType === "git_executable_unavailable") {
    throw new GitInspectionError(result.stderr);
  }
  if (result.exitCode === "timeout") throw new GitInspectionError("Git repository inspection timed out.");
  if (result.exitCode === "process_output_limit_exceeded") throw new GitInspectionError("Git repository inspection exceeded the diagnostic output limit.");
  throw new Error("Git repository inspection failed.");
}

// Delegate repository discovery to Git. In particular, .git can be a pointer to a
// separate admin directory and commondir can itself be relative to that directory.
export async function gitControlDirectories(cwd, env = null, prefix = [], runGit = runTrustedGit) {
  const query = async args => {
    const result = await runGit([...prefix, "rev-parse", ...args], cwd, 15_000, env);
    const directory = gitOutputPath(result.stdout);
    requireGitInspectionResult(result);
    if (!path.isAbsolute(directory)) throw new Error("Could not locate Git administrative directory.");
    return directory;
  };
  const [gitDir, commonDir] = await Promise.all([
    query(["--absolute-git-dir"]), query(["--path-format=absolute", "--git-common-dir"]),
  ]);
  return { gitDir, commonDir };
}

// Files under the common .git/ directory that Git honours but that no patch ever shows:
// info/attributes sets filter, diff, merge, eol and text attributes for every path (the file
// counterpart of the core.attributesfile key refused below), and objects/info/alternates adds
// another directory to the object store. A line that is neither blank nor a comment makes
// the file effective. Reported next to the config keys, under these labels.
const GIT_CONTROL_FILES_WITH_EFFECT = [
  ["info/attributes", ["info", "attributes"]],
  ["objects/info/alternates", ["objects", "info", "alternates"]],
];

async function inspectGitControlFilesWithEffect(commonDir) {
  const effective = [];
  for (const [label, segments] of GIT_CONTROL_FILES_WITH_EFFECT) {
    let text = "";
    try {
      text = (await readGitControlFile(path.join(commonDir, ...segments))).toString("utf8");
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
    }
    if (text.split(/\r?\n/).some((line) => line.trim() && !line.trim().startsWith("#"))) effective.push(label);
  }
  return effective;
}

export async function inspectGitControls(cwd, env = null, prefix = [], {
  runGit = runTrustedGit, buildGitEnv = buildTrustedGitEnv,
} = {}) {
  const unsafeKeys = new Set();
  try {
    const [listed, directories] = await Promise.all([
      runGit([...prefix, "config", "--no-includes", "--null", "--show-scope", "--name-only", "--list"], cwd, 15_000, env),
      gitControlDirectories(cwd, env, prefix, runGit),
    ]);
    // Keep only repository-controlled scopes. The bridge deliberately supplies its
    // own command-scoped settings such as core.fsmonitor and credential.helper.
    function repositoryRecords(result) {
      requireGitInspectionResult(result);
      const fields = result.stdout.split("\0");
      if (fields.pop() !== "" || fields.length % 2 !== 0) throw new Error("Invalid Git config records.");
      const records = [];
      for (let index = 0; index < fields.length; index += 2) {
        if (fields[index] === "local" || fields[index] === "worktree") records.push(fields[index + 1]);
      }
      return records;
    }
    const keys = repositoryRecords(listed);
    const unsafePattern = /^(?:filter\..*|diff\..*\.(?:command|textconv)|diff\.external|merge\..*\.driver|core\.(?:attributesfile|sshcommand|pager|editor|gitproxy|askpass)|credential\..*|http(?:\..*)?\.extraheader|url\..*\.insteadof|include(?:if)?\..*|gpg\..*|log\.showsignature|extensions\.partialclone|pager\..*|sequence\.editor|uploadpack\..*|remote\..*\.(?:uploadpack|receivepack|promisor|partialclonefilter))$/is;
    for (const key of keys.filter(key => unsafePattern.test(key))) {
      // Scope URLs and include conditions can themselves contain private data.
      const label = key.replace(/^(url|http|credential|includeif)\..+\.([^.]+)$/is, "$1.<scope>.$2");
      unsafeKeys.add(redactSensitiveText(label).replace(/[\x00-\x1f\x7f]/g, "?"));
    }
    if (keys.some(key => key.toLowerCase() === "core.fsmonitor")) {
      const result = await runGit([...prefix, "config", "--no-includes", "--null", "--show-scope", "--get-all", "core.fsmonitor"], cwd, 15_000, env);
      if (repositoryRecords(result).some(value => value && !/^(?:true|false|yes|no|on|off|1|0)$/i.test(value))) unsafeKeys.add("core.fsmonitor");
    }
    for (const label of await inspectGitControlFilesWithEffect(directories.commonDir)) unsafeKeys.add(label);
    // Inspect the entire index from its admin directory even for calls from a
    // subdirectory. A gitlink is a separate repository whose controls are unknown.
    if (!unsafeKeys.size) {
      const indexEnv = buildGitEnv(env);
      indexEnv.GIT_DIR = directories.gitDir;
      if (indexEnv.GIT_INDEX_FILE) indexEnv.GIT_INDEX_FILE = path.resolve(cwd || process.cwd(), indexEnv.GIT_INDEX_FILE);
      if (await gitIndexHasGitlinks(directories.gitDir, indexEnv)) unsafeKeys.add("gitlink");
    }
  } catch (error) {
    return {
      ok: false,
      errorType: "git_repository_config_unreadable",
      error: error instanceof GitInspectionError ? error.message : "Could not inspect the repository's Git configuration and control files.",
      unsafeKeys: [],
    };
  }
  const sortedUnsafeKeys = [...unsafeKeys].sort();
  return sortedUnsafeKeys.length
    ? {
        ok: false,
        errorType: "git_repository_config_unsafe",
        error: `Repository contains unsupported Git controls or submodules: ${sortedUnsafeKeys.join(", ")}.`,
        unsafeKeys: sortedUnsafeKeys,
      }
    : { ok: true, errorType: null, error: "", unsafeKeys: [] };
}
