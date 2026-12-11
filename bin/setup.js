#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { isMainModule, requireSelfTestRun, selfTestPassed } from "./main-module.js";
import { recordCliFailure, redactCliText } from "./ops-log.js";
import { renderSkills, hashContent, SKILL_PACKAGE_VERSION, selectStandaloneDelegates } from "./skill-package.js";
import { isFullyQualifiedWindowsExe } from "../lib/windows-process-guard.js";
import { GIT_EXECUTABLE_ENV, resolveTrustedGitExecutable } from "../lib/git-executable.js";
import { assertProjectStatePlacement, checkPrivateProjectDirectory, lstatIfPresent, projectStatePaths } from "../lib/state/project-paths.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const USAGE = "node bin/setup.js [--project-dir <absolute-directory>] [--yes] [--dry-run] [--client auto|codex|claude|both|cursor|<comma-separated clients>] [--skip-claude-code] [--profile pure|gemini] [--v2-plugin-package-root <absolute-npm-prefix>] [--v2-plugin-tree-sha256 <approved-sha256>] [--opencode-data-home <dir>] [--opencode-state-home <dir>] [--opencode-executable <absolute-native-path>] [--runtime-dir <dir>] [--state-dir <dir>] [--codex-home <dir>] [--claude-config <file>] [--cursor-config <file>] [--cursor-home <dir>] [--provider-limit N] [--skills] [--workers opencode,codex,pi] [--pi-safety deny|unsandboxed-worktree] [--delegates opencode,codex,pi|none] [--standalone-delegates all|<keys>|none] [--self-test]";
requireSelfTestRun(import.meta.url);
// The OpenCode version the managed profiles were reviewed and tested on (the Gemini
// profile's plugin manifest pins exactly this one).
const OPENCODE_PINNED_VERSION = "1.18.32";
const OPENCODE_V2_PINNED_VERSION = "2.2.2";
const OPENCODE_V2_PLUGIN = "@cortexkit/opencode-antigravity-auth@3.0.19";
const OPENCODE_V2_GEMINI_MODEL = "google/antigravity-gemini-3.8-flash@high";
const PROJECT_USER_ENV = ["CODEX_OPENCODE_MODEL_ALLOWLIST", "CODEX_OPENCODE_REQUIRE_RUNTIME_MODEL_EVIDENCE",
  "CODEX_OPENCODE_PASSTHROUGH_ENV", "CODEX_OPENCODE_ALLOW_SENSITIVE_ENV", "CODEX_OPENCODE_PROVIDER_ROUTES",
  "CODEX_OPENCODE_PROJECT_USAGE_BUDGET", "CODEX_OPENCODE_USAGE_TARIFFS"];
const PROJECT_SUBPROCESS_ENV = new Set(["COMSPEC", "LANG", "LC_ALL", "LC_CTYPE", "NO_COLOR", "PATH", "PATHEXT",
  "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "SYSTEMROOT", "TZ", "WINDIR", GIT_EXECUTABLE_ENV]);

function isFullyQualifiedProjectPath(value, paths = path) {
  return paths.isAbsolute(value) && (paths.sep !== "\\" || paths.parse(value).root.length > 1);
}

function parseArguments(argv, env = process.env) {
  const options = { yes: false, dryRun: false, skipClaudeCode: false, client: "auto", profile: "pure", providerLimit: 2, selfTest: false };
  const valued = { "--project-dir": "projectDir", "--client": "client", "--profile": "profile", "--runtime-dir": "runtimeDir", "--state-dir": "stateDir", "--codex-home": "codexHome", "--claude-config": "claudeConfigPath", "--cursor-config": "cursorConfigPath", "--cursor-home": "cursorHome", "--provider-limit": "providerLimit", "--host-home": "hostHome", "--claude-home": "claudeHome", "--delegates": "delegates", "--standalone-delegates": "standaloneDelegates", "--workers": "workers", "--pi-safety": "piSafety", "--v2-plugin-package-root": "v2PluginPackageRoot", "--v2-plugin-tree-sha256": "v2PluginTreeSha256", "--opencode-data-home": "opencodeDataHome", "--opencode-state-home": "opencodeStateHome" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--opencode-executable") {
      if (!argv[i + 1] || !path.isAbsolute(argv[i + 1]) || /\.(?:cmd|bat|ps1)$/i.test(argv[i + 1])) throw new Error("--opencode-executable requires an absolute native executable path (no shell wrapper).");
      options.opencodeExecutable = argv[++i];
    } else if (valued[arg]) {
      if (!argv[i + 1] || argv[i + 1].startsWith("--")) throw new Error(`${arg} requires a value.`);
      options[valued[arg]] = argv[++i];
      if (arg === "--provider-limit") options.providerLimitExplicit = true;
    } else if (arg === "--yes") options.yes = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--skip-claude-code") options.skipClaudeCode = true;
    else if (arg === "--self-test") options.selfTest = true;
    else if (arg === "--skills") options.packageSkills = true;
    else if (arg === "--migrate-project-state") options.migrateProjectState = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  const home = (process.platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME) || homedir();
  if (options.migrateProjectState && !options.projectDir) throw new Error("--migrate-project-state requires --project-dir.");
  if (options.migrateProjectState && !options.dryRun && !options.yes) throw new Error("Preview project state migration with --dry-run, then pass --yes to apply it.");
  if (options.projectDir !== undefined) {
    if (!isFullyQualifiedProjectPath(options.projectDir)) throw new Error("--project-dir requires a fully qualified absolute directory.");
    options.projectDir = path.resolve(options.projectDir);
    const conflictingFlags = ["--runtime-dir", "--state-dir", "--codex-home", "--host-home", "--claude-config", "--claude-home",
      "--cursor-config", "--cursor-home", "--opencode-data-home", "--opencode-state-home", "--v2-plugin-package-root", "--v2-plugin-tree-sha256"];
    const conflict = conflictingFlags.find(flag => options[valued[flag]] !== undefined);
    if (conflict) throw new Error(`--project-dir sets local paths and cannot be combined with ${conflict}.`);
    if (argv.includes("--client") && options.client !== "codex") throw new Error("--project-dir supports only --client codex.");
    if (options.profile !== "pure") throw new Error("--project-dir supports only --profile pure.");
    if ((options.workers || "opencode").split(",").some(name => name !== "opencode")
      || (options.delegates !== "none" && (options.delegates || "opencode").split(",").some(name => name !== "opencode"))) {
      throw new Error("--project-dir supports only the OpenCode worker and bridge delegate.");
    }
    if (options.standaloneDelegates !== undefined && options.standaloneDelegates !== "none") {
      throw new Error("--project-dir cannot install standalone delegates.");
    }
    const codexHome = path.join(options.projectDir, ".codex");
    if (!path.relative(home, options.projectDir) || !path.relative(env.CODEX_HOME || path.join(home, ".codex"), codexHome)) {
      throw new Error("--project-dir must not use the global Codex or user home configuration.");
    }
    options.codexHome = codexHome;
    options.client = "codex";
    if (!options.providerLimitExplicit) options.providerLimit = 1;
  }
  if (!["pure", "gemini"].includes(options.profile)) throw new Error("--profile must be pure or gemini.");
  if (options.v2PluginPackageRoot && !path.isAbsolute(options.v2PluginPackageRoot)) throw new Error("--v2-plugin-package-root requires an absolute npm-prefix directory.");
  if (options.v2PluginPackageRoot) options.v2PluginPackageRoot = path.resolve(options.v2PluginPackageRoot);
  if (options.v2PluginPackageRoot && options.profile !== "gemini") throw new Error("--v2-plugin-package-root is only used by --profile gemini.");
  if (options.v2PluginTreeSha256 !== undefined) {
    if (options.profile !== "gemini" || !/^[a-f0-9]{64}$/i.test(options.v2PluginTreeSha256)) {
      throw new Error("--v2-plugin-tree-sha256 requires an approved SHA-256 digest and --profile gemini.");
    }
    options.v2PluginTreeSha256 = options.v2PluginTreeSha256.toLowerCase();
  }
  for (const name of ["opencodeDataHome", "opencodeStateHome"]) {
    if (options[name] && !path.isAbsolute(options[name])) throw new Error(`--${name === "opencodeDataHome" ? "opencode-data-home" : "opencode-state-home"} requires an absolute directory.`);
    if (options[name]) options[name] = path.resolve(options[name]);
  }
  if (!["auto", "both", "all"].includes(options.client) && options.client.split(",").some(name => !["codex", "claude", "cursor"].includes(name))) throw new Error("--client supports auto, codex, claude, both, cursor, all or comma-separated client names.");
  if (options.cursorConfigPath && options.client !== "all" && !options.client.split(",").includes("cursor")) throw new Error("--cursor-config requires --client cursor (alone or in a client list).");
  if (options.skipClaudeCode) {
    if (!["auto", "codex"].includes(options.client)) throw new Error("--skip-claude-code means --client codex.");
    options.client = "codex";
  }
  options.providerLimit = Number(options.providerLimit);
  if (!Number.isSafeInteger(options.providerLimit) || options.providerLimit < 1 || options.providerLimit > 32) throw new Error("--provider-limit must be an integer from 1 to 32.");
  options.codexHome = path.resolve(options.codexHome || env.CODEX_HOME || path.join(home, ".codex"));
  options.runtimeDir = path.resolve(options.runtimeDir || path.join(options.codexHome, "opencode-bridge-runtime"));
  options.stateDir = path.resolve(options.stateDir || path.join(options.codexHome, "codex-opencode-mcp"));
  if (options.projectDir) {
    Object.assign(options, projectStatePaths(path.resolve(home), options.projectDir));
  }
  options.claudeConfigPath = path.resolve(options.claudeConfigPath || path.join(env.CLAUDE_CONFIG_DIR || home, ".claude.json"));
  options.configPath = path.join(options.codexHome, "config.toml");
  options.hostHome = path.resolve(options.hostHome || home);
  options.claudeHome = path.resolve(options.claudeHome || env.CLAUDE_CONFIG_DIR || path.join(options.hostHome, ".claude"));
  options.cursorHome = path.resolve(options.cursorHome || path.join(options.hostHome, ".cursor"));
  options.cursorConfigPath = path.resolve(options.cursorConfigPath || path.join(options.cursorHome, "mcp.json"));
  // OpenCode remains the required discovery/admission runtime even with another worker.
  options.workers = [...new Set(["opencode", ...String(options.workers || "opencode").split(",")])];
  if (options.workers.some(name => !["opencode", "codex", "pi"].includes(name))) throw new Error("--workers supports opencode,codex,pi only.");
  options.piSafety ||= "deny";
  if (!["deny", "unsandboxed-worktree"].includes(options.piSafety) || (options.piSafety !== "deny" && !options.workers.includes("pi"))) throw new Error("--pi-safety supports deny or unsandboxed-worktree with --workers pi.");
  options.delegates = options.delegates === "none" ? [] : [...new Set(String(options.delegates || "opencode").split(","))];
  if (options.delegates.some(name => !["opencode", "codex", "pi"].includes(name))) throw new Error("--delegates supports opencode,codex,pi or none only.");
  if (!argv.includes("--delegates")) for (const worker of options.workers) if (!options.delegates.includes(worker)) options.delegates.push(worker);
  options.standaloneDelegates = selectStandaloneDelegates(options.standaloneDelegates, { platform: process.platform });
  if (options.standaloneDelegates.length) options.packageSkills = true;
  return options;
}

// Never feed JSON/paths through a command shell. Resolve Windows npm shims to
// their package bin instead; POSIX executables and native Windows EXEs run directly.
function findCommand(name, env = process.env) {
  const executable = candidate => {
    try {
      if (!statSync(candidate).isFile()) return false;
      accessSync(candidate, process.platform === "win32" ? constants.F_OK : constants.X_OK);
      return true;
    } catch { return false; }
  };
  if (path.isAbsolute(name)) return executable(name) ? { command: name, args: [] } : null;
  const pathValue = Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1] || "";
  for (const directory of pathValue.split(path.delimiter).filter(Boolean)) {
    for (const extension of process.platform === "win32" ? [".exe", ".cmd", ""] : [""]) {
      const candidate = path.join(directory.replace(/^"|"$/g, ""), name + extension);
      if (!executable(candidate)) continue;
      if (extension === ".cmd") {
        const packageName = { codex: "@openai/codex", claude: "@anthropic-ai/claude-code", opencode: "opencode-ai" }[name];
        if (!packageName) continue;
        try {
          const root = path.join(directory, "node_modules", packageName);
          const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
          const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.[name];
          const script = bin && path.resolve(root, bin);
          if (script && existsSync(script)) return path.extname(script).toLowerCase() === ".exe"
            ? { command: script, args: [] } : { command: process.execPath, args: [script] };
        } catch { /* Try the next PATH candidate. */ }
      } else return { command: candidate, args: [] };
    }
  }
  return null;
}

function runCommand(command, args, env) {
  if (!command) return { status: null, error: new Error("not on PATH"), stdout: "", stderr: "" };
  return spawnSync(command.command, [...command.args, ...args], { encoding: "utf8", windowsHide: true, env, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
}

function versionAtLeast(version, minimum) {
  const parts = version.replace(/^v/, "").split(".").map(Number);
  for (let i = 0; i < minimum.length; i += 1) {
    if (parts[i] !== minimum[i]) return parts[i] > minimum[i];
  }
  return true;
}

// One MCP client is enough: the bridge serves Codex and Claude Code from the same entry.
// `auto` takes whichever is installed (both when both are); an explicit choice must be present.
function selectClients(choice, found) {
  const codex = Boolean(found.codex);
  const claude = Boolean(found.claude);
  if (choice === "auto") {
    if (codex || claude) return { codex, claude };
    return { codex: false, claude: false, error: "clients: missing; install Codex CLI (npm install -g @openai/codex) or Claude Code (https://code.claude.com/docs/en/setup): the bridge needs one MCP client, not both." };
  }
  const names = choice === "both" ? ["codex", "claude"] : choice === "all" ? ["codex", "claude", "cursor"] : choice.split(",");
  const wanted = Object.fromEntries(["codex", "claude", "cursor"].map(name => [name, names.includes(name)]));
  const absent = Object.keys(wanted).filter((name) => wanted[name] && name !== "cursor" && !found[name]);
  if (absent.length) return { codex: false, claude: false, error: `clients: missing; --client ${choice} needs ${absent.join(" and ")} on PATH.` };
  return wanted;
}

function projectSubprocessEnvironment(baseEnv, root, stateDir) {
  const env = {};
  for (const [name, value] of Object.entries(baseEnv || {})) {
    const key = name.toUpperCase();
    if (PROJECT_SUBPROCESS_ENV.has(key)) env[key] = value;
  }
  return { ...env, HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root,
    APPDATA: path.join(root, "appdata"), LOCALAPPDATA: path.join(root, "localappdata"), CODEX_HOME: path.join(root, "codex"),
    XDG_CONFIG_HOME: path.join(root, "config"), XDG_DATA_HOME: path.join(root, "data"),
    XDG_STATE_HOME: path.join(root, "state"), XDG_CACHE_HOME: path.join(root, "cache"), OPENCODE_TEST_HOME: root,
    OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_PROJECT_DISABLE: "true", OPENCODE_DISABLE_AUTOUPDATE: "true",
    GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"), GIT_CONFIG_SYSTEM: path.join(root, "gitconfig-system"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_TEMPLATE_DIR: "", GIT_TERMINAL_PROMPT: "0",
    ...(stateDir ? { CODEX_OPENCODE_STATE_DIR: stateDir } : {}) };
}

function preflight(options, dependencies) {
  if (!options.projectDir) return checkPrerequisites(options, dependencies);
  // Both clients can create files even on --version. A disposable home keeps the
  // destination untouched until setup is approved and avoids the operator's auth.
  const probe = mkdtempSync(path.join(tmpdir(), "bridge-project-probe-"));
  try {
    const opencodeExecutable = options.opencodeExecutable || dependencies.env?.CODEX_OPENCODE_EXECUTABLE;
    const env = projectSubprocessEnvironment(dependencies.env, probe);
    return checkPrerequisites({ ...options, opencodeExecutable }, { ...dependencies, env });
  } finally { rmSync(probe, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

function checkPrerequisites(options, { env, log, commands = {}, run = runCommand, nodeVersion = process.versions.node }) {
  let ok = versionAtLeast(nodeVersion, [22, 13, 0]);
  log(`node: ${ok ? "ok" : "wrong version"} (${nodeVersion}); required >=22.13.0${ok ? "" : "; install: https://nodejs.org/"}`);
  const found = {};
  const exactOpenCode = options.profile === "gemini" || options.packageSkills;
  const openCodeHint = options.profile === "gemini"
    ? `OpenCode ${OPENCODE_PINNED_VERSION} for V1 or exactly ${OPENCODE_V2_PINNED_VERSION} with ${OPENCODE_V2_PLUGIN} for V2: https://opencode.ai/docs/`
    : options.packageSkills
      ? `exactly OpenCode ${OPENCODE_PINNED_VERSION} for V1 or exactly OpenCode ${OPENCODE_V2_PINNED_VERSION} for V2 (the packaged Skills are qualified on these versions): https://opencode.ai/docs/`
      : `OpenCode ${OPENCODE_PINNED_VERSION} or newer for V1, or exactly OpenCode ${OPENCODE_V2_PINNED_VERSION} for V2: https://opencode.ai/docs/`;
  const hints = { git: "https://git-scm.com/downloads", opencode: openCodeHint, codex: "npm install -g @openai/codex", claude: "https://code.claude.com/docs/en/setup" };
  // B-176: no Python: the TOML entry is read in-process (bin/fresh-healthcheck.js).
  const clientProbes = options.projectDir ? ["codex"]
    : options.client !== "cursor" || options.workers?.includes("codex") || options.delegates?.includes("codex") ? ["codex", "claude"] : [];
  for (const name of ["git", "opencode", ...clientProbes]) {
    if (Object.hasOwn(commands, name)) {
      found[name] = commands[name];
    } else if (name === "git") {
      try {
        found.git = { command: resolveTrustedGitExecutable(env), args: [] };
      } catch (error) {
        log(`git: ${error.message}`);
        found.git = null;
      }
    } else {
      found[name] = findCommand(name === "opencode" ? options.opencodeExecutable || env.CODEX_OPENCODE_EXECUTABLE || name : name, env);
    }
    // OpenCode eagerly mkdirs <XDG_CONFIG_HOME>/opencode even for --version.
    // In a dry run use the checkout's already-existing opencode directory, so
    // probing its version cannot create the planned runtime as a side effect.
    const probeEnv = name === "opencode" && options.dryRun && !options.projectDir ? { ...env, XDG_CONFIG_HOME: ROOT } : env;
    const result = run(found[name], ["--version"], probeEnv);
    const output = `${result.stdout || ""}${result.stderr || ""}`.trim();
    const version = /\bv?(\d+\.\d+\.\d+)\b/.exec(output)?.[1];
    const missing = Boolean(result.error) || result.status !== 0;
    // OpenCode: the Gemini profile needs the exact pinned version (its plugin manifest binds
    // it); the pure profile accepts the pinned version or newer and refuses older ones, which
    // were never run with these agent profiles.
    const openCodeNotPinned = name === "opencode" && version !== OPENCODE_PINNED_VERSION;
    // A version that does not parse, or a 0.0.0 development build, is not judged old.
    const openCodeTooOld = name === "opencode" && Boolean(version) && !version.startsWith("0.0.0")
      && !versionAtLeast(version, OPENCODE_PINNED_VERSION.split(".").map(Number));
    const v2 = name === "opencode" && version?.startsWith("2.");
    if (name === "opencode") { found.openCodeVersion = version || ""; found.openCodeMajor = v2 ? "2" : "1"; }
    const pluginRootValid = Boolean(options.v2PluginPackageRoot && (() => {
      try {
        if (!statSync(options.v2PluginPackageRoot).isDirectory()) return false;
        const pkg = JSON.parse(readFileSync(path.join(options.v2PluginPackageRoot, "node_modules", "@cortexkit", "opencode-antigravity-auth", "package.json"), "utf8"));
        return pkg.name === "@cortexkit/opencode-antigravity-auth" && pkg.version === "3.0.19"
          && statSync(path.join(options.v2PluginPackageRoot, "package-lock.json")).isFile();
      } catch { return false; }
    })());
    const wrong = !missing && name === "opencode" && (v2
      ? version !== OPENCODE_V2_PINNED_VERSION || (options.profile === "gemini" && !pluginRootValid)
      : exactOpenCode ? openCodeNotPinned : openCodeTooOld);
    log(`${name}: ${missing ? "missing" : wrong ? "wrong version" : "ok"}${version ? ` (${version})` : ""}${missing || wrong ? `; install: ${hints[name]}` : ""}`);
    if (missing) found[name] = null;
    if ((missing && !["codex", "claude"].includes(name)) || wrong) ok = false;
    if (options.profile === "gemini" && v2 && !pluginRootValid) {
      log(`OpenCode V2 Gemini: supply an npm prefix containing ${OPENCODE_V2_PLUGIN} with --v2-plugin-package-root.`);
      ok = false;
    }
    if (v2 && !missing && !wrong) {
      log(`OpenCode V2: ${version}; bridge tasks use a private --standalone server and an isolated ${options.profile} profile.`);
    } else if (name === "opencode" && !missing && !wrong && openCodeNotPinned && (!version || version.startsWith("0.0.0"))) {
      log(`Note: OpenCode reported ${version ? `development build ${version}` : "no readable version"}; the pure profile accepts it untested. npm run smoke:live proves it after setup.`);
    } else if (name === "opencode" && !missing && !wrong && openCodeNotPinned) {
      log(`Note: OpenCode ${version} is newer than the tested ${OPENCODE_PINNED_VERSION}; the pure profile accepts it. npm run smoke:live proves it after setup.`);
    }
  }
  const clients = selectClients(options.client, found);
  if ((options.workers?.includes("codex") || options.packageSkills && options.delegates.includes("codex")) && !found.codex) {
    log("delegates: missing; --delegates codex requires the Codex CLI on PATH.");
    ok = false;
  }
  if (clients.error) {
    log(clients.error);
    ok = false;
  } else {
    log(`clients: ${[clients.codex && "codex", clients.claude && "claude", clients.cursor && "cursor (configuration only; desktop connection not checked)"].filter(Boolean).join(" + ")}${options.client === "auto" ? " (detected)" : ""}`);
  }
  // Auth commands may refresh local credentials. A dry run never runs them.
  let needsAuth = false;
  if (ok && !options.projectDir) for (const [name, args] of [["codex", ["login", "status"]], ["opencode", ["auth", "list"]], ["claude", ["auth", "status"]]]) {
    if (!found[name] || (name !== "opencode" && !clients[name])) continue;
    if (name === "opencode" && options.profile === "gemini" && found.openCodeMajor === "2") {
      needsAuth = true;
      log("OpenCode V2 Gemini: the Bridge profile uses a separate Antigravity pool; complete its browser login after setup. Personal CLI/Desktop auth is not reused.");
      continue;
    }
    if (options.dryRun) { log(`Would check sign-in: ${name} ${args.join(" ")} (not run in dry-run)`); continue; }
    const result = run(found[name], args, env);
    const text = `${result.stdout || ""}${result.stderr || ""}`;
    const authMissing = result.error || result.status !== 0 || /not (?:logged|signed) in|0 credentials|no credentials|"loggedIn"\s*:\s*false/i.test(text);
    needsAuth ||= Boolean(authMissing);
    log(`${name} sign-in: ${authMissing ? "Warning: sign in before a live model smoke" : "check ok (provider readiness still needs smoke:live)"}`);
  }
  return { ok, needsAuth, commands: found, clients: { codex: Boolean(clients.codex), claude: Boolean(clients.claude), cursor: Boolean(clients.cursor) } };
}

// Cursor uses the same stdio entry as Claude, but rejects malformed containers
// rather than replacing user data. Keep unrelated servers and per-entry settings.
function rewriteCursorConfig(text, entry) {
  const document = text === null ? {} : JSON.parse(text);
  const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!object(document) || (Object.hasOwn(document, "mcpServers") && !object(document.mcpServers))) {
    throw new Error("Cursor config must be a JSON object with an object mcpServers.");
  }
  const current = document.mcpServers?.opencode;
  if (current !== undefined && !object(current)) throw new Error("Cursor mcpServers.opencode must be a JSON object.");
  const desired = { ...current, type: "stdio", command: entry.command, args: entry.args, env: entry.env };
  // These remote-transport fields cannot accompany the local bridge entry.
  for (const key of ["url", "headers", "auth"]) delete desired[key];
  if (isDeepStrictEqual(current, desired)) return text;
  document.mcpServers = { ...document.mcpServers, opencode: desired };
  return `${JSON.stringify(document, null, 2)}\n`;
}

async function optionalText(file) {
  return readFile(file, "utf8").catch((error) => { if (error.code === "ENOENT") return null; throw error; });
}

// One complete unified hunk, without a dependency or temporary diff files.
function preview(file, before, after) {
  if (before === null) return `CREATE ${file}\n${after}`;
  const lines = (text) => text.split(/\r?\n/).filter((line, i, all) => i !== all.length - 1 || line !== "");
  const oldLines = lines(before), newLines = lines(after);
  return `--- ${file}\n+++ ${file}\n@@ -1,${oldLines.length} +1,${newLines.length} @@\n${oldLines.map((line) => `-${line}`).join("\n")}\n${newLines.map((line) => `+${line}`).join("\n")}\n`;
}

async function confirm() {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return /^y(?:es)?$/i.test((await rl.question("Apply these setup changes? [y/N] ")).trim()); }
  finally { rl.close(); }
}

function projectEntryHash(entry) {
  const managed = structuredClone(entry);
  delete managed.env_vars;
  for (const key of PROJECT_USER_ENV) delete managed.env?.[key];
  return hashContent(JSON.stringify(managed, (_key, value) => typeof value === "bigint" ? value.toString() : value));
}

async function verifyProjectSetup(options, { commands, baseEnv, log, healthRun = runCommand }) {
  const fixture = await mkdtemp(path.join(tmpdir(), "bridge-project-verification-"));
  try {
    const env = projectSubprocessEnvironment(baseEnv, fixture, options.stateDir);
    if (path.isAbsolute(commands.git.command) && !commands.git.args.length) env[GIT_EXECUTABLE_ENV] = commands.git.command;
    const repo = path.join(fixture, "repo");
    const initialized = runCommand(commands.git, ["init", "-q", repo], env);
    if (initialized.error || initialized.status !== 0) {
      throw new Error(`Setup Git verification failed: ${initialized.stderr || initialized.error?.message || initialized.status}`);
    }
    const node = { command: process.execPath, args: [] };
    const doctor = runCommand(node, [path.join(ROOT, "bin", "daily-doctor.js"), "--setup-check", "--config", options.configPath, "--cwd", repo], env);
    log(`${doctor.stdout || ""}${doctor.stderr || ""}`.trim());
    if (doctor.error || doctor.status !== 0) throw new Error("Setup verification failed; inspect doctor evidence.");
    const smoke = healthRun(node, [path.join(ROOT, "bin", "live-smoke.js"), "--health-only", "--isolated-state", "--config", options.configPath], env);
    log(`${smoke.stdout || ""}${smoke.stderr || ""}`.trim());
    if (smoke.error || smoke.status !== 0) throw new Error("Setup verification failed; inspect health evidence.");
  } finally { await rm(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

async function runSetup(options, dependencies = {}) {
  if (process.platform === "win32" && options.standaloneDelegates?.includes("opencode")) {
    throw new Error("The original opencode-delegate is unavailable through Bridge setup on Windows because its relay runs through a shell. Select --standalone-delegates opencode-safe or use the managed --delegates opencode option.");
  }
  const log = dependencies.log || ((line) => process.stdout.write(`${line}\n`));
  const projectMode = Boolean(options.projectDir);
  const transactional = projectMode || options.packageSkills;
  const baseEnv = dependencies.env || process.env;
  const env = projectMode ? baseEnv : {
    ...baseEnv, CODEX_HOME: options.codexHome, CLAUDE_CONFIG_DIR: path.dirname(options.claudeConfigPath), XDG_CONFIG_HOME: options.runtimeDir,
  };
  const { runSync, assertNoLinkedComponents } = await import("./sync-managed-runtime.js");
  const windowsProcessGuard = process.platform === "win32"
    ? String(baseEnv.CODEX_OPENCODE_WINDOWS_PROCESS_GUARD || "").trim()
    : "";
  if (windowsProcessGuard) {
    if (!isFullyQualifiedWindowsExe(windowsProcessGuard)) {
      throw new Error("CODEX_OPENCODE_WINDOWS_PROCESS_GUARD requires a fully qualified .exe path.");
    }
    await assertNoLinkedComponents(windowsProcessGuard);
    if (!(await stat(windowsProcessGuard)).isFile()) throw new Error("The Windows process guard must be a regular file.");
  }
  const rustCore = String(baseEnv.CODEX_OPENCODE_RUST_CORE || "").trim();
  if (rustCore) {
    if (!(process.platform === "win32" ? isFullyQualifiedWindowsExe(rustCore) : path.isAbsolute(rustCore))) {
      throw new Error("CODEX_OPENCODE_RUST_CORE requires a fully qualified executable path.");
    }
    await assertNoLinkedComponents(rustCore);
    if (!(await stat(rustCore)).isFile()) throw new Error("The Rust core must be a regular file.");
  }
  const siblingWasm = rustCore ? path.join(path.dirname(rustCore), "redaction_wasm.wasm") : "";
  const checkoutWasm = path.join(ROOT, "native", "redaction-wasm", "target", "wasm32-unknown-unknown", "release", "redaction_wasm.wasm");
  const redactionWasm = String(baseEnv.CODEX_OPENCODE_REDACTION_WASM
    || [siblingWasm, checkoutWasm].find((file) => file && existsSync(file)) || "").trim();
  if (redactionWasm) {
    if (!path.isAbsolute(redactionWasm)) throw new Error("CODEX_OPENCODE_REDACTION_WASM requires an absolute path.");
    await assertNoLinkedComponents(redactionWasm);
    if (!(await stat(redactionWasm)).isFile()) throw new Error("The redaction wasm must be a regular file.");
  }
  if (projectMode) {
    await assertNoLinkedComponents(options.projectDir);
    const project = await stat(options.projectDir).catch(error => { if (error.code === "ENOENT" || error.code === "ENOTDIR") return null; throw error; });
    if (!project?.isDirectory()) throw new Error("--project-dir must be an existing directory.");
    const userLocations = [[options.hostHome, options.projectDir],
      [baseEnv.CODEX_HOME || path.join(options.hostHome, ".codex"), options.codexHome]];
    if (options.packageSkills) userLocations.push([path.join(options.hostHome, ".agents", "skills"), path.join(options.projectDir, ".agents", "skills")]);
    for (const [userPath, destination] of userLocations) {
      const canonical = await realpath(userPath).catch(error => { if (error.code === "ENOENT" || error.code === "ENOTDIR") return null; throw error; });
      if (canonical && !path.relative(canonical, destination)) throw new Error("--project-dir must not use the global Codex or user home configuration.");
    }
    Object.assign(options, projectStatePaths(options.hostHome, await realpath(options.projectDir)));
    const { runTrustedGit } = await import("../lib/git-control.js");
    await assertProjectStatePlacement(options.projectDir, options, runTrustedGit);
    await checkPrivateProjectDirectory(options.base);
    const openCodeHomes = [options.opencodeDataHome, options.opencodeStateHome, options.opencodeCacheHome];
    for (const file of [options.configPath, options.runtimeDir, ...openCodeHomes.map(home => path.join(home, "opencode"))]) {
      await assertNoLinkedComponents(file);
    }
  }
  const checked = dependencies.checked || preflight(options, { ...dependencies, env, log });
  if (!checked.ok) return 1;
  const { assertNoPendingSetup, applySetupChanges } = await import("./setup-transaction.js");
  // Both setup paths refuse an unresolved recovery journal before planning or
  // writing anything, not only the public --skills installer.
  await assertNoPendingSetup(options.stateDir);
  const { clientToolTimeoutSeconds, rewriteCodexConfig, rewriteClaudeConfig, repinnableLibSha256, repinnableServerSha256, syncClaudeCodeEntry, replaceConfigAtomically } = await import("./release-activate.js");
  const { parse: parseToml, stringify: stringifyToml } = await import("smol-toml");
  const original = await optionalText(options.configPath);
  let projectEntry;
  let migration;
  if (projectMode) {
    if (original !== null) {
      try { projectEntry = parseToml(original, { integersAsBigInt: "asNeeded" }).mcp_servers?.opencode; }
      catch { throw new Error(`Could not parse the existing project Codex config as TOML: ${options.configPath}`); }
    }
    const legacy = path.join(options.codexHome, "codex-opencode-mcp");
    const registered = projectEntry?.env?.CODEX_OPENCODE_STATE_DIR;
    const isLegacy = typeof registered === "string" && path.isAbsolute(registered) && !path.relative(legacy, registered);
    const isCurrent = typeof registered === "string" && path.isAbsolute(registered) && !path.relative(options.stateDir, registered);
    if (isLegacy && !options.migrateProjectState) {
      throw new Error("This project uses legacy state. Preview with --migrate-project-state --dry-run before switching its registration.");
    }
    if (isLegacy) {
      await assertNoPendingSetup(legacy);
      const { planProjectStateMigration } = await import("./project-state-migration.js");
      migration = await planProjectStateMigration(legacy, options.stateDir);
    } else {
      if (options.migrateProjectState && !isCurrent) throw new Error("Project state migration requires the original managed project registration.");
      await checkPrivateProjectDirectory(options.stateDir);
    }
  }
  const { resolvePluginManifestEntryPath } = await import("./plugin-manifest-paths.js");
  const { createHash } = await import("node:crypto");
  const hash = (content) => createHash("sha256").update(content).digest("hex");
  const source = path.join(ROOT, "opencode");
  const runtime = path.join(options.runtimeDir, "opencode");
  const releaseManifestPath = path.join(ROOT, "release-manifest.json");
  let expectedReleaseManifestSha256 = "";
  if (existsSync(releaseManifestPath) && options.profile === "gemini" && checked.commands?.openCodeMajor === "2") {
    await assertNoLinkedComponents(releaseManifestPath);
    const releaseBytes = await readFile(releaseManifestPath);
    const releaseManifest = JSON.parse(releaseBytes.toString("utf8"));
    if (releaseManifest.version !== 1 || !releaseManifest.files || typeof releaseManifest.files !== "object") {
      throw new Error("The companion immutable release manifest is invalid.");
    }
    expectedReleaseManifestSha256 = hash(releaseBytes);
  }
  // B-092: lib/ is pinned with server.js, from the same checkout; a server pin without it
  // would make the bridge refuse to start.
  const libSha256 = await repinnableLibSha256(path.join(ROOT, "server.js"));
  const bridgeEnv = {
    ...(windowsProcessGuard ? { CODEX_OPENCODE_WINDOWS_PROCESS_GUARD: windowsProcessGuard } : {}),
    ...(rustCore ? { CODEX_OPENCODE_RUST_CORE: rustCore } : {}),
    ...(redactionWasm ? { CODEX_OPENCODE_REDACTION_WASM: redactionWasm } : {}),
    ...(checked.commands?.openCodeMajor === "2" ? { CODEX_OPENCODE_CLI_MAJOR: "2" } : {}),
    ...(checked.commands?.opencode?.command && path.isAbsolute(checked.commands.opencode.command)
      && !checked.commands.opencode.args?.length ? { CODEX_OPENCODE_EXECUTABLE: checked.commands.opencode.command } : {}),
    ...(checked.commands?.git?.command && path.isAbsolute(checked.commands.git.command)
      && !checked.commands.git.args?.length ? { [GIT_EXECUTABLE_ENV]: checked.commands.git.command } : {}),
    XDG_CONFIG_HOME: options.runtimeDir,
    ...(options.opencodeDataHome ? { XDG_DATA_HOME: options.opencodeDataHome } : {}),
    ...(options.opencodeStateHome ? { XDG_STATE_HOME: options.opencodeStateHome } : {}),
    ...(options.opencodeCacheHome ? { XDG_CACHE_HOME: options.opencodeCacheHome } : {}),
    CODEX_OPENCODE_AGENT_DIR: path.join(runtime, "agents"),
    CODEX_OPENCODE_SKILL_DIR: path.join(runtime, "skills"),
    CODEX_OPENCODE_STATE_DIR: options.stateDir,
    ...(projectMode ? { CODEX_OPENCODE_PROJECT_DIR: options.projectDir } : {}),
    CODEX_OPENCODE_ALLOW_EXTERNAL_PLUGINS: "false",
    CODEX_OPENCODE_WORKTREE_MODE: "write",
    CODEX_OPENCODE_WORKTREE_ROOT: "global",
    CODEX_OPENCODE_QUEUE_MODE: "sqlite",
    CODEX_OPENCODE_QUEUE_RETENTION_DAYS: "30",
    CODEX_OPENCODE_SOURCE_DIRT_POLICY: "unrelated_ok",
    CODEX_OPENCODE_PROVIDER_CONCURRENCY_LIMIT: String(options.providerLimit),
    CODEX_OPENCODE_VALIDATION_EXECUTABLE_ALLOWLIST: "git",
    CODEX_OPENCODE_REQUIRE_RUNTIME_MODEL_EVIDENCE: "false",
    CODEX_OPENCODE_EXPECTED_SERVER_SHA256: await repinnableServerSha256(path.join(ROOT, "server.js")),
    ...(libSha256 ? { CODEX_OPENCODE_EXPECTED_LIB_SHA256: libSha256 } : {}),
    ...(expectedReleaseManifestSha256 ? { CODEX_OPENCODE_EXPECTED_RELEASE_MANIFEST_SHA256: expectedReleaseManifestSha256 } : {}),
    ...(projectMode ? { CODEX_OPENCODE_EXTERNAL_RUNNERS: "", CODEX_OPENCODE_AUTO_INTEGRATE: "false", CODEX_OPENCODE_BUILDER_MODEL_FALLBACK: "false" } : {}),
    ...(options.workers?.some(name => name !== "opencode") ? {
      CODEX_OPENCODE_EXTERNAL_RUNNERS: options.workers.filter(name => name !== "opencode").join(","),
    } : {}),
    ...(options.workers?.includes("pi") ? { CODEX_OPENCODE_PI_SAFETY: options.piSafety } : {}),
  };
  const { buildRuntimePins, RUNTIME_PINS_ENV } = await import("./lib-digest.js");
  bridgeEnv[RUNTIME_PINS_ENV] = await buildRuntimePins(ROOT, bridgeEnv);
  const files = [];
  const manifestPath = path.join(options.stateDir, "installation-manifest.json");
  let previousManifest = null;
  if (transactional) {
    const installedManifest = migration ? path.join(migration.source, "installation-manifest.json") : manifestPath;
    await assertNoLinkedComponents(installedManifest);
    const text = await optionalText(installedManifest);
    if (text !== null) {
      previousManifest = JSON.parse(text);
      if (previousManifest.version !== 1 || !Array.isArray(previousManifest.files)) throw new Error(`Invalid installation manifest: ${manifestPath}`);
    }
  }
  const planned = new Map();
  const addFile = async (file, content, kind = "runtime") => {
    const key = process.platform === "win32" ? file.toLowerCase() : file;
    const previous = planned.get(key);
    if (previous) {
      if (previous.content !== content || previous.kind !== kind) throw new Error(`Setup destinations overlap: ${file}`);
      return;
    }
    planned.set(key, { file, content, kind });
    await assertNoLinkedComponents(file);
    const before = await optionalText(file);
    if (transactional && !["codex", "claude", "cursor", "manifest"].includes(kind) && before !== null && before !== content) {
      const owned = previousManifest?.files.find(entry => entry.file === file);
      if (!owned || owned.sha256 !== hashContent(before)) throw new Error(`User-modified or unowned installation conflict: ${file}; preserve it and choose a separate destination or review it manually.`);
    }
    if (before !== content) files.push({ file, before, content, kind });
  };
  let managedConfig = await readFile(path.join(source, "opencode.jsonc"), "utf8");
  let v2Plugin = null;
  let v2SettingsContent = "";
  const isV2 = checked.commands?.openCodeMajor === "2";
  const readApprovedV2Plugin = async () => {
    if (!options.v2PluginPackageRoot) throw new Error("OpenCode V2 Gemini requires an explicit --v2-plugin-package-root.");
    if (!/^[a-f0-9]{64}$/i.test(options.v2PluginTreeSha256 || "")) {
      throw new Error(`OpenCode V2 Gemini ${OPENCODE_V2_PLUGIN} requires --v2-plugin-tree-sha256 from a reviewed npm prefix.`);
    }
    const { inspectV2PluginPackageRoot, verifyApprovedV2PluginTree } = await import("../lib/v2-plugin-package.js");
    await assertNoLinkedComponents(options.v2PluginPackageRoot);
    const plugin = await inspectV2PluginPackageRoot(options.v2PluginPackageRoot, OPENCODE_V2_PLUGIN);
    verifyApprovedV2PluginTree(plugin, options.v2PluginTreeSha256);
    return plugin;
  };
  if (projectMode || isV2) {
    const parsed = JSON.parse(managedConfig);
    delete parsed.plugin;
    if (isV2) parsed.plugins = [];
    if (options.profile === "gemini") {
      v2Plugin = await readApprovedV2Plugin();
      const pluginRelative = path.relative(path.resolve(options.runtimeDir), v2Plugin.root);
      const pluginIsOutsideRuntime = pluginRelative === ".." || pluginRelative.startsWith(`..${path.sep}`) || path.isAbsolute(pluginRelative);
      if (!pluginRelative || !pluginIsOutsideRuntime) {
        throw new Error("The V2 Antigravity package tree must be outside the mutable OpenCode runtime profile.");
      }
      parsed.plugins = [v2Plugin.packageRoot];
    }
    // V2 has more built-in tools; deny unknown actions unless the managed role grants them.
    if (isV2) parsed.permission = { "*": "deny", read: "allow", glob: "allow", grep: "allow", skill: "allow" };
    managedConfig = JSON.stringify(parsed, null, 2) + "\n";
  }
  await addFile(path.join(runtime, "opencode.jsonc"), managedConfig);
  if (options.profile === "gemini" && checked.commands?.openCodeMajor === "2") {
    const settingsPath = path.join(source, "antigravity.json");
    const settingsContent = await readFile(settingsPath, "utf8");
    v2SettingsContent = settingsContent;
    const settings = JSON.parse(settingsContent);
    const requiredValues = {
      auto_update: false, debug: false, debug_tui: false, cli_first: false,
      quota_fallback: false, quota_style_fallback: false,
      account_selection_strategy: "sticky", pid_offset_enabled: false,
      soft_quota_threshold_percent: 90,
    };
    for (const [key, expected] of Object.entries(requiredValues)) {
      if (settings[key] !== expected) throw new Error(`V2 Antigravity setting ${key} differs from the reviewed local policy.`);
    }
    await addFile(path.join(runtime, "antigravity.json"), settingsContent);
  } else if (options.profile === "gemini") {
    const manifestPath = path.join(source, "plugin-integrity-manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    if (manifest.version !== 1 || manifest.openCodeVersion !== "1.18.32" || manifest.configs?.length !== 1 || manifest.settings?.length !== 1 || !manifest.plugins?.length) throw new Error("Unsupported managed Gemini manifest.");
    for (const [entry, basename] of [[manifest.configs[0], "opencode.jsonc"], [manifest.settings[0], "antigravity.json"]]) {
      const expected = path.join(source, basename);
      if (resolvePluginManifestEntryPath(entry.path, manifestPath) !== expected) throw new Error(`Gemini manifest must bind this checkout's ${basename}.`);
      const content = await readFile(expected);
      if (hash(content) !== entry.sha256) throw new Error(`Gemini ${basename} differs from the reviewed manifest; regenerate it first.`);
      await addFile(path.join(runtime, basename), content.toString("utf8"));
      entry.path = path.join(runtime, basename);
    }
    const content = `${JSON.stringify(manifest, null, 2)}\n`;
    await addFile(path.join(runtime, "plugin-integrity-manifest.json"), content);
    bridgeEnv.CODEX_OPENCODE_ALLOW_EXTERNAL_PLUGINS = "true";
    bridgeEnv.CODEX_OPENCODE_EXTERNAL_PLUGIN_ALLOWLIST = manifest.plugins.map((entry) => entry.specifier).join(",");
    bridgeEnv.CODEX_OPENCODE_PLUGIN_MANIFEST_PATH = path.join(runtime, "plugin-integrity-manifest.json");
    bridgeEnv.CODEX_OPENCODE_EXPECTED_PLUGIN_MANIFEST_SHA256 = hash(content);
    log("Gemini: reviewed plugin cache and provider sign-in must already exist (REFERENCE: Managed Gemini OAuth profile); health smoke will verify the cache.");
  }
  const syncOptions = { source, agentDir: bridgeEnv.CODEX_OPENCODE_AGENT_DIR, skillDir: bridgeEnv.CODEX_OPENCODE_SKILL_DIR, apply: false, removeStale: false };
  const sync = await runSync(syncOptions);
  for (const plan of sync.plans) for (const action of plan.actions.filter((item) => item.action !== "stale")) {
    await addFile(path.join(plan.targetRoot, action.relative), await readFile(path.join(plan.sourceRoot, action.relative), "utf8"), "managed");
  }
  if (v2Plugin) {
    await assertNoLinkedComponents(options.v2PluginPackageRoot);
    const runtimeFiles = {};
    for (const item of planned.values()) {
      const relative = path.relative(options.runtimeDir, item.file);
      if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
      runtimeFiles[relative.split(path.sep).join("/")] = hash(item.content);
    }
    const configPath = path.join(runtime, "opencode.jsonc");
    const settingsPath = path.join(runtime, "antigravity.json");
    const v2Manifest = {
      version: 2,
      openCodeVersion: OPENCODE_V2_PINNED_VERSION,
      plugins: [v2Plugin],
      configs: [{ path: configPath, sha256: hash(managedConfig), scope: "global", plugins: [v2Plugin.packageRoot] }],
      settings: [{ path: settingsPath, sha256: hash(v2SettingsContent), requiredValues: {
        auto_update: false, debug: false, debug_tui: false, cli_first: false,
        quota_fallback: false, quota_style_fallback: false,
        account_selection_strategy: "sticky", pid_offset_enabled: false,
        soft_quota_threshold_percent: 90,
      } }],
      runtimeProfile: { root: options.runtimeDir, files: runtimeFiles },
    };
    const v2ManifestPath = path.join(options.stateDir, "v2-plugin-integrity-manifest.json");
    const v2ManifestContent = `${JSON.stringify(v2Manifest, null, 2)}\n`;
    await addFile(v2ManifestPath, v2ManifestContent, "manifest");
    bridgeEnv.CODEX_OPENCODE_ALLOW_EXTERNAL_PLUGINS = "true";
    bridgeEnv.CODEX_OPENCODE_EXTERNAL_PLUGIN_ALLOWLIST = OPENCODE_V2_PLUGIN;
    bridgeEnv.CODEX_OPENCODE_PLUGIN_MANIFEST_PATH = v2ManifestPath;
    bridgeEnv.CODEX_OPENCODE_EXPECTED_PLUGIN_MANIFEST_SHA256 = hash(v2ManifestContent);
    log(`V2 Gemini profile: ${OPENCODE_V2_PLUGIN}; package tree, config, settings, agents and skills are hash-pinned. Complete Antigravity pool browser login in this isolated profile before Gemini inference.`);
  }
  const ownedProjectEntry = projectEntry !== undefined && previousManifest?.projectMcpEntrySha256 === projectEntryHash(projectEntry);
  if (migration && !ownedProjectEntry) throw new Error("Project state migration refused an unowned or modified project registration.");
  if (ownedProjectEntry) {
    for (const key of PROJECT_USER_ENV) {
      if (typeof projectEntry.env?.[key] === "string") bridgeEnv[key] = projectEntry.env[key];
    }
    if (!options.providerLimitExplicit) bridgeEnv.CODEX_OPENCODE_PROVIDER_CONCURRENCY_LIMIT = projectEntry.env.CODEX_OPENCODE_PROVIDER_CONCURRENCY_LIMIT;
  }
  if (!projectMode && checked.commands?.openCodeMajor === "2" && original !== null) {
    try {
      const priorEnv = parseToml(original)?.mcp_servers?.opencode?.env || {};
      if (priorEnv.CODEX_OPENCODE_CLI_MAJOR === "2") {
        for (const name of ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) {
          if (typeof priorEnv[name] === "string" && path.isAbsolute(priorEnv[name])) bridgeEnv[name] = priorEnv[name];
        }
        for (const name of ["CODEX_OPENCODE_MODEL_ALLOWLIST", "CODEX_OPENCODE_REQUIRE_RUNTIME_MODEL_EVIDENCE", "CODEX_OPENCODE_BUILDER_MODEL_FALLBACK"]) {
          if (typeof priorEnv[name] === "string" && priorEnv[name].trim()) bridgeEnv[name] = priorEnv[name];
        }
        if (!options.providerLimitExplicit && /^\d+$/.test(String(priorEnv.CODEX_OPENCODE_PROVIDER_CONCURRENCY_LIMIT || ""))) {
          const previousLimit = Number(priorEnv.CODEX_OPENCODE_PROVIDER_CONCURRENCY_LIMIT);
          if (previousLimit >= 1 && previousLimit <= 32) bridgeEnv.CODEX_OPENCODE_PROVIDER_CONCURRENCY_LIMIT = String(previousLimit);
        }
      }
    } catch { throw new Error("The existing Codex MCP config could not be parsed safely while preserving its OpenCode V2 data paths."); }
  }
  if (v2Plugin) {
    const previousModels = String(bridgeEnv.CODEX_OPENCODE_MODEL_ALLOWLIST || "").split(",").map(value => value.trim()).filter(Boolean);
    bridgeEnv.CODEX_OPENCODE_MODEL_ALLOWLIST = [...new Set([...previousModels, OPENCODE_V2_GEMINI_MODEL])].join(",");
    bridgeEnv.CODEX_OPENCODE_BUILDER_MODEL_FALLBACK = "false";
  }
  const timeout = clientToolTimeoutSeconds(bridgeEnv);
  log(`tool_timeout_sec = ${timeout} (provider wait + longest agent + validation + 5 min)`);
  const entryText = projectMode ? stringifyToml({ mcp_servers: { opencode: {
    command: process.execPath, args: [path.join(ROOT, "server.js")], cwd: options.projectDir,
    startup_timeout_sec: 120, tool_timeout_sec: timeout,
    ...(projectEntry?.env_vars === undefined ? {} : { env_vars: projectEntry.env_vars }), env: bridgeEnv,
  } } }) + "\n" : ["[mcp_servers.opencode]", `command = ${JSON.stringify(process.execPath)}`,
    `args = [${JSON.stringify(path.join(ROOT, "server.js"))}]`, "startup_timeout_sec = 120", `tool_timeout_sec = ${timeout}`, "",
    "[mcp_servers.opencode.env]", ...Object.entries(bridgeEnv).map(([key, value]) => `${key} = ${JSON.stringify(value)}`), ""].join("\n");
  let rewritten;
  try { rewritten = rewriteCodexConfig(original || "", entryText); }
  catch (error) {
    if (!projectMode) throw error;
    throw new Error(`Could not update [mcp_servers.opencode] while preserving the existing project TOML: ${options.configPath}`);
  }
  const unchangedProjectEntry = projectEntry !== undefined && isDeepStrictEqual(projectEntry, rewritten.entry);
  if (projectEntry !== undefined && !unchangedProjectEntry && !ownedProjectEntry) {
    throw new Error(`Existing [mcp_servers.opencode] conflict in ${options.configPath}; preserve it and review the project entry before retrying setup.`);
  }
  await addFile(options.configPath, unchangedProjectEntry ? original : rewritten.text, "codex");
  const { codex: useCodex, claude: useClaude, cursor: useCursor } = projectMode ? { codex: true } : checked.clients;
  // The TOML entry is the bridge's canonical MCP entry: the doctor, the health smoke and
  // `release:activate --sync-clients` read it and rebuild the Claude Code entry from it. It is
  // written even when Codex is not installed; Codex uses it as soon as it is.
  if (!useCodex) log(`Codex CLI not installed: the bridge keeps its canonical MCP entry in ${options.configPath} anyway (doctor, smoke and release:activate read it; Codex uses it once installed).`);
  const claudeOriginal = useClaude ? await optionalText(options.claudeConfigPath) : null;
  if (useClaude) await addFile(options.claudeConfigPath, rewriteClaudeConfig(claudeOriginal, rewritten.entry), "claude");
  else log(`Claude Code registration skipped (${options.client === "codex" ? "--client codex" : "claude missing"}).`);
  if (useCursor) {
    await assertNoLinkedComponents(options.cursorConfigPath);
    await addFile(options.cursorConfigPath, rewriteCursorConfig(await optionalText(options.cursorConfigPath), rewritten.entry), "cursor");
  }
  const restartSteps = projectMode ? `Restart Codex in the trusted project ${options.projectDir} and use /mcp to check the opencode entry. Verify the selected provider separately.`
    : [...[useCodex && "Restart Codex.", useClaude && "Restart Claude Code.", useCursor && "Restart Cursor, enable opencode in MCP settings and check get_opencode_bridge_status."].filter(Boolean), "Run npm run smoke:live once."].map((step, index) => `${index + 1}. ${step}`).join("\n");
  if (options.packageSkills) {
    const skills = await renderSkills({ delegates: options.delegates, standaloneDelegates: options.standaloneDelegates });
    // Cursor also discovers ~/.agents/skills: use one common root when both clients are selected.
    const roots = [...(useCodex ? [path.join(options.projectDir || options.hostHome, ".agents", "skills")] : useCursor ? [path.join(options.cursorHome, "skills")] : []), ...(useClaude ? [path.join(options.claudeHome, "skills")] : [])];
    for (const root of roots) for (const [relative, content] of skills) await addFile(path.join(root, relative), content, "skill");
    log(`${projectMode ? "Project" : "Public host"} skills: ${roots.join(", ")}; delegates: ${options.delegates.join(", ") || "none"}. Worker skills remain separate.`);
    if (options.standaloneDelegates?.length) log(`Independent skills: ${options.standaloneDelegates.join(", ")}. Their relays run outside Bridge locks, scope checks, worktrees and receipts. CLI setup, authentication and background service bootstrap are separate.`);
  }
  if (transactional) {
    const inventory = new Map((previousManifest?.files || []).map(item => [item.file, item]));
    for (const item of planned.values()) inventory.set(item.file, { file: item.file, sha256: hashContent(item.content), component: item.kind });
    await addFile(manifestPath, JSON.stringify({ version: 1, packageVersion: SKILL_PACKAGE_VERSION, delegates: options.delegates,
      standaloneDelegates: options.standaloneDelegates,
      client: options.client, workers: options.workers, piSafety: options.piSafety,
      ...(projectMode ? { projectMcpEntrySha256: projectEntryHash(rewritten.entry) } : {}),
      files: [...inventory.values()].sort((a, b) => a.file.localeCompare(b.file)), backups: previousManifest?.backups || [] }, null, 2) + "\n", "manifest");
  }
  if (projectMode) {
    log(`Private project state: ${options.stateDir}`);
    log("Keep the machine-specific .codex/config.toml, .codex/opencode-bridge-runtime/ and any installed .agents/skills/ files out of version control.");
  }
  if (migration) {
    log(`Project state migration ${options.dryRun ? "preview" : "plan"}: ${migration.source} -> ${migration.destination}`);
    log(`SQLite databases: ${migration.databases.length}. Close Codex, OpenCode and queue workers before applying. The legacy state is retained for recovery.`);
  }
  if (files.length) for (const file of files) {
    if (projectMode && file.kind === "codex" && file.before !== null) {
      log(`UPDATE ${file.file} [mcp_servers.opencode]${projectEntry === undefined ? " (add entry)" : " (refresh managed settings)"}`);
    } else log(redactCliText(preview(file.file, file.before, file.content)));
    if (["codex", "claude", "cursor"].includes(file.kind) && file.before !== null) log(`Backup: ${file.file}.setup-backup-<time> (original bytes)`);
  }
  else log("Setup already complete; nothing to change.");
  if (options.dryRun) { log(`Dry-run: ${files.length} file(s) would be written. No files written; doctor and health smoke run only after apply.`); return 0; }
  if (!files.length && !transactional) { log(restartSteps); return 0; }
  if (files.length && !options.yes && !await (dependencies.confirm || confirm)()) { log("Setup write refused. Re-run with --yes to accept the displayed changes."); return 2; }
  // Recheck the complete preview before the first write, not only per config.
  for (const file of files) {
    await assertNoLinkedComponents(file.file);
    if (await optionalText(file.file) !== file.before) throw new Error(`Concurrent edit: ${file.file}; refusing to overwrite it.`);
  }
  // The approval still applies when the freshly previewed profile is about to be published.
  if (v2Plugin) await readApprovedV2Plugin();
  if (transactional) {
    if (projectMode) {
      await checkPrivateProjectDirectory(options.base, true);
      if (!migration) await checkPrivateProjectDirectory(options.stateDir, true);
    }
    const verify = projectMode ? () => verifyProjectSetup(options, { commands: checked.commands, baseEnv, log, healthRun: dependencies.healthRun }) : async () => {
      const { runDailyDoctor, formatReport } = await import("./daily-doctor.js");
      // A downloaded/portable package need not itself be a Git checkout. Probe
      // Git in an owned disposable repository; actual job repositories still
      // go through the normal executor's repository checks.
      const doctorRepo = await mkdtemp(path.join(tmpdir(), "bridge-install-git-"));
      let report;
      try {
        const gitEnv = projectSubprocessEnvironment(env, doctorRepo, options.stateDir);
        const initialized = spawnSync(checked.commands.git.command, [...checked.commands.git.args, "init", "-q", doctorRepo],
          { env: gitEnv, encoding: "utf8", windowsHide: true, timeout: 30_000 });
        if (initialized.error || initialized.status !== 0) throw new Error(`Setup Git verification failed: ${initialized.stderr || initialized.error?.message || initialized.status}`);
        report = await runDailyDoctor({ configPath: options.configPath, cwd: doctorRepo, stateDir: options.stateDir, claudeConfigPath: options.claudeConfigPath, skipClaudeCode: !useClaude });
        log(formatReport(report));
      } finally { await rm(doctorRepo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
      const smoke = (dependencies.healthRun || runCommand)({ command: process.execPath, args: [] }, [path.join(ROOT, "bin", "live-smoke.js"), "--health-only", "--config", options.configPath], env);
      log(`${smoke.stdout || ""}${smoke.stderr || ""}`.trim());
      if (!report.ok || smoke.error || smoke.status !== 0) throw new Error("Setup verification failed; inspect doctor/health evidence.");
    };
    const apply = () => applySetupChanges(files, { stateDir: options.stateDir, log, verify, beforeWrite: dependencies.beforeWrite });
    if (migration) {
      const { migrateProjectState } = await import("./project-state-migration.js");
      await migrateProjectState(migration, apply);
    } else if (files.length) await apply();
    else await verify();
    log(`Setup verified. Status: ${projectMode ? "auth-unchecked" : checked.needsAuth ? "needs-auth" : "ready"}; needs-restart. Manifest: ${manifestPath}. Diagnostics: ${path.join(options.stateDir, "logs")}\n${restartSteps}`);
    if (options.workers?.includes("pi")) log(`Pi worker: safety ${options.piSafety}; ${options.piSafety === "deny" ? "execution disabled until explicitly accepted" : "no OS sandbox; trusted inputs only"}. Pi CLI/auth and an exact model allowlist must be configured separately; see docs/pi-worker.md. Light mode does not support Pi.`);
    return 0;
  }
  const stamp = `${new Date().toISOString().replace(/[^0-9]/g, "")}-${process.pid}`;
  for (const file of files.filter((item) => !["managed", "claude"].includes(item.kind))) {
    await assertNoLinkedComponents(file.file);
    if (await optionalText(file.file) !== file.before) throw new Error(`Concurrent edit: ${file.file}; refusing to overwrite it.`);
    await mkdir(path.dirname(file.file), { recursive: true });
    if (file.before === null) await writeFile(file.file, file.content, { flag: "wx", mode: 0o600 });
    else {
      if (["codex", "cursor"].includes(file.kind)) {
        const backup = `${file.file}.setup-backup-${stamp}`;
        await writeFile(backup, file.before, { flag: "wx", mode: 0o600 });
        log(`Backup written: ${backup}`);
      }
      await replaceConfigAtomically(file.file, file.content, stamp, file.before);
    }
  }
  const applied = await runSync({ ...syncOptions, apply: true });
  if (applied.applied.some((item) => !item.ok)) throw new Error(`Managed runtime sync failed: ${JSON.stringify(applied.applied.filter((item) => !item.ok))}`);
  if (useClaude) {
    await assertNoLinkedComponents(options.claudeConfigPath);
    const result = await syncClaudeCodeEntry(options.configPath, { configOnly: true, claudeConfigPath: options.claudeConfigPath, expectedText: claudeOriginal });
    log(result.message);
    if (!result.ok) throw new Error(result.message);
  }
  const { runDailyDoctor, formatReport } = await import("./daily-doctor.js");
  // An explicit skip must not compare an old Claude entry to the new Codex one.
  const report = await runDailyDoctor({ configPath: options.configPath, cwd: ROOT, stateDir: options.stateDir,
    claudeConfigPath: options.claudeConfigPath, skipClaudeCode: !useClaude });
  log(formatReport(report));
  const smoke = runCommand({ command: process.execPath, args: [] }, [path.join(ROOT, "bin", "live-smoke.js"), "--health-only", "--config", options.configPath], env);
  log(`${smoke.stdout || ""}${smoke.stderr || ""}`.trim());
  if (!report.ok || smoke.error || smoke.status !== 0) throw new Error("Setup verification failed; inspect the doctor/smoke output and the setup backup before retrying.");
  log(`Setup verified.\n${restartSteps}`);
  return 0;
}

async function selfTest() {
  const fixture = await realpath(await mkdtemp(path.join(tmpdir(), "bridge-setup-self-test-")));
  try {
    const options = parseArguments(["--codex-home", path.join(fixture, "codex"), "--claude-config", path.join(fixture, "claude.json"), "--dry-run", "--yes"]);
    assert.equal(options.stateDir, path.join(options.codexHome, "codex-opencode-mcp"));
    assert.throws(() => parseArguments(["--provider-limit", "0"]), /1 to 32/);
    assert.throws(() => parseArguments(["--profile", "other"]), /pure or gemini/);
    const { rewriteCodexConfig, clientToolTimeoutSeconds } = await import("./release-activate.js");
    assert.equal(clientToolTimeoutSeconds(), 3000);
    assert.equal(clientToolTimeoutSeconds({ CODEX_OPENCODE_BUILDER_TIMEOUT_MS: "2700000", CODEX_OPENCODE_VALIDATION_TIMEOUT_MS: "900000" }), 5100);
    const prefix = '# untouched\r\nmodel = "x"\r\n';
    const suffix = '[mcp_servers.other] # keep\r\ncommand = "other"\r\n';
    const entry = '[mcp_servers.opencode]\ncommand = "node"\nargs = ["server.js"]\n[mcp_servers.opencode.env]\nA = "b"\n';
    const rewritten = rewriteCodexConfig(prefix + entry.replace(/\n/g, "\r\n") + suffix, entry);
    assert.equal(rewritten.text, prefix + entry.replace(/\n/g, "\r\n") + suffix);
    const messages = [];
    const commands = Object.fromEntries(["git", "opencode", "codex"].map((name) => [name, { command: name, args: [] }]));
    commands.claude = null;
    const run = (command) => command ? { status: 0, stdout: "1.18.32", stderr: "" } : { status: 1 };
    const dry = await runSetup(options, { commands, run, log: (line) => messages.push(line) });
    assert.equal(dry, 0);
    assert.equal(existsSync(options.codexHome), false, "dry-run creates no directories");
    assert.match(messages.join("\n"), /No files written/);
    // B-092: the planned entry pins lib/ next to server.js, with this checkout's digest.
    const { libDigest } = await import("./lib-digest.js");
    const libSha256 = (await libDigest(ROOT)).sha256;
    assert.match(messages.join("\n"), new RegExp(`CODEX_OPENCODE_EXPECTED_SERVER_SHA256 = "[a-f0-9]{64}"\\nCODEX_OPENCODE_EXPECTED_LIB_SHA256 = "${libSha256}"`));
    selfTestPassed("setup");
  } finally { await rm(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

// B-058: a failed setup is recorded in the operations log of the state directory it was
// setting up (--state-dir, default <codex-home>/codex-opencode-mcp), so `npm run incidents`
// finds an install problem too. A dry run promises to create nothing, so it records only into
// a state directory that already exists.
function recordSetupFailure(options, error, exitCode) {
  if (options?.projectDir) return false;
  const stateDir = options?.stateDir || "";
  if (options?.dryRun && !existsSync(stateDir)) return false;
  return recordCliFailure("setup", error, { stateDir, exitCode });
}

if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2);
  const projectRequested = argv.some(arg => arg === "--project-dir" || arg.startsWith("--project-dir="));
  let options = null;
  (async () => {
    options = parseArguments(argv);
    if (options.help) {
      process.stdout.write(`Usage: ${USAGE}\nProject state migration: --project-dir <directory> --migrate-project-state --dry-run (preview) or --yes (apply).\n`);
      return;
    }
    if (options.selfTest) { await selfTest(); return; }
    // The preflight lines say which prerequisite failed; keep them for the log line.
    const problems = [];
    const log = (line) => {
      process.stdout.write(`${line}\n`);
      if (/: (?:missing|wrong version)\b/.test(String(line))) problems.push(String(line));
    };
    const code = await runSetup(options, { log });
    // A missing Codex or Claude Code is a problem only when no usable client was found.
    const clientsMissing = problems.some((line) => line.startsWith("clients: missing"));
    const reported = problems.filter((line) => clientsMissing || !/^(?:codex|claude): missing\b/.test(line));
    if (code === 1) recordSetupFailure(options, { name: "setup_preflight_failed", message: `Setup preflight failed: ${reported.join("; ") || "a prerequisite check failed"}` }, 1);
    if (code === 2) recordSetupFailure(options, { name: "setup_write_refused", message: "Setup write refused: the displayed changes were not accepted. Re-run with --yes to accept them." }, 2);
    process.exitCode = code;
  })().catch((error) => {
    process.stderr.write(`Setup failed: ${error.message}\n`);
    if (options && !options.selfTest) recordSetupFailure(options, error, 2);
    else if (!options && !projectRequested) recordCliFailure("setup", error, { exitCode: 2 });
    process.exitCode = 2;
  });
}

export { findCommand, isFullyQualifiedProjectPath, parseArguments, preflight, preview, runSetup };
