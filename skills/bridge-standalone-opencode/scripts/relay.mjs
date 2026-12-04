#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { open, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

const windows = process.platform === "win32";
const TOKEN = /^[a-z0-9][a-z0-9_.-]{0,127}$/i;
const MODEL = /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.@~:/-]{0,199}$/i;
const SESSION = /^ses_[a-z0-9_-]{1,120}$/i;
const BASE_ENV = "PATH PATHEXT SYSTEMROOT WINDIR SYSTEMDRIVE HOME USERPROFILE APPDATA LOCALAPPDATA TMP TEMP TMPDIR LANG LC_ALL LC_CTYPE TERM XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME XDG_STATE_HOME".split(" ");
const WINDOWS_NPM_ENTRY = /^(?:\.\.\\|node_modules\\)(?:opencode-ai|@opencode\\cli)\\bin\\opencode(?:\.exe|\.js)?$/i;
const HELP = "Usage: node relay.mjs [--cd <directory>] [--brief <file>] [--model <provider/model>] [--agent <name> | --read-only] [--session <ses_id>]\nThe brief comes from stdin when --brief is omitted. The default agent is plan.";

function parseOptions() {
  let values;
  try {
    ({ values } = parseArgs({ options: {
      cd: { type: "string" }, brief: { type: "string" }, model: { type: "string" },
      agent: { type: "string" }, "read-only": { type: "boolean" }, session: { type: "string" },
      help: { type: "boolean", short: "h" },
    } }));
  } catch {
    throw new Error("Invalid options. Use --help for the supported arguments.");
  }
  if (values.model !== undefined && !MODEL.test(values.model)) throw new Error("The model must be a provider/model identifier.");
  if (values.agent !== undefined && !TOKEN.test(values.agent)) throw new Error("The agent must be a single name.");
  if (values.session !== undefined && !SESSION.test(values.session)) throw new Error("The session must be an OpenCode ses_ identifier.");
  if (values["read-only"] && values.agent && values.agent !== "plan") throw new Error("--read-only requires the plan agent.");
  return { ...values, agent: values.agent ?? "plan" };
}

function envValue(name) {
  if (!windows) return process.env[name];
  const key = Object.keys(process.env).find(candidate => candidate.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : process.env[key];
}

function systemEnvironment(cwd) {
  const env = { PWD: cwd };
  for (const name of BASE_ENV) {
    const value = envValue(name);
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function providerKey(model) {
  const selection = envValue("BRIDGE_STANDALONE_OPENCODE_KEY");
  if (!selection) return {};
  const match = /^([a-z0-9][a-z0-9_.-]*):([A-Z][A-Z0-9_]*_(?:KEY|TOKEN))$/i.exec(selection);
  if (!match) throw new Error("BRIDGE_STANDALONE_OPENCODE_KEY must select one provider:key environment variable.");
  const [, provider, name] = match;
  if (model?.split("/")[0] !== provider) throw new Error("The selected key provider does not match --model.");
  const value = envValue(name);
  if (!value) throw new Error(`The selected provider key variable ${name} is missing.`);
  return { [name]: value };
}

function absoluteLocalPath(value) {
  return windows ? /^[a-z]:[\\/]/i.test(value) : path.isAbsolute(value);
}

function isWithin(parent, file) {
  const relative = path.relative(parent, file);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function npmWindowsCommand(shim) {
  const directory = path.dirname(shim);
  const lines = (await readFile(shim, "utf8")).split(/\r?\n/);
  const forwarded = lines.filter(line => /%\*\s*$/.test(line));
  // Read only npm's final forwarding line. The batch file itself does not run.
  const match = forwarded.length === 1 && /(?:^"|"\s+")%(?:dp0%|~dp0)\\([^"\r\n]+)"\s+%\*\s*$/i.exec(forwarded[0]);
  if (!match || !WINDOWS_NPM_ENTRY.test(match[1])) throw new Error("Unsupported OpenCode npm shim. Configure the absolute path to the native OpenCode executable.");
  const target = await realpath(path.resolve(directory, match[1]));
  const packages = await realpath(match[1].startsWith("..\\") ? path.dirname(directory) : path.join(directory, "node_modules"));
  if (!isWithin(packages, target) || !(await stat(target)).isFile()) throw new Error("The OpenCode npm entry is outside its package directory.");
  return path.extname(target).toLowerCase() === ".exe"
    ? { command: target, prefix: [] }
    : { command: process.execPath, prefix: [target] };
}

async function locateCommand(env) {
  const configured = envValue("BRIDGE_STANDALONE_OPENCODE_EXECUTABLE");
  if (configured && !absoluteLocalPath(configured)) throw new Error("The configured OpenCode executable must be an absolute local path.");
  const directories = (env.PATH || "").split(path.delimiter).map(directory => directory.replace(/^"(.*)"$/, "$1")).filter(absoluteLocalPath);
  const names = windows ? ["opencode.exe", "opencode.cmd"] : ["opencode"];
  const candidates = configured ? [configured] : directories.flatMap(directory => names.map(name => path.join(directory, name)));
  for (const candidate of candidates) {
    const executable = await realpath(candidate).catch(error => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return "";
      throw error;
    });
    if (!executable || !(await stat(executable)).isFile()) continue;
    if (!windows || /\.exe$/i.test(executable)) return { command: executable, prefix: [] };
    if (/\.cmd$/i.test(executable)) return npmWindowsCommand(executable);
    throw new Error("Select a native .exe or a standard OpenCode npm shim on Windows.");
  }
  throw new Error("OpenCode was not found. Configure BRIDGE_STANDALONE_OPENCODE_EXECUTABLE or use an absolute PATH entry.");
}

function versionMajor({ command, prefix }, cwd, env) {
  try {
    const version = execFileSync(command, [...prefix, "--version"], {
      cwd, env, shell: false, windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 15_000, maxBuffer: 16_384,
    }).trim();
    const match = /^(?:opencode\s+)?v?([12])\.\d+\.\d+[^\s]*$/i.exec(version);
    if (match) return Number(match[1]);
  } catch {
    // The failed probe's output may contain local paths or environment details.
  }
  throw new Error("Could not verify an OpenCode V1 or V2 executable.");
}

async function run() {
  const options = parseOptions();
  if (options.help) { console.log(HELP); return 0; }
  const key = providerKey(options.model);
  const cwd = await realpath(options.cd ?? process.cwd());
  if (!(await stat(cwd)).isDirectory()) throw new Error("The working directory must be a directory.");
  if (!options.brief && process.stdin.isTTY) throw new Error("Pipe a briefing on stdin or pass --brief.");
  const env = systemEnvironment(cwd);
  const launcher = await locateCommand(env);
  const major = versionMajor(launcher, cwd, env);
  const args = [...launcher.prefix, "run", ...(major === 2 ? ["--standalone"] : []), "--format", "json", "--agent", options.agent];
  if (options.model) args.push("--model", options.model);
  if (options.session) args.push("--session", options.session);
  const briefing = options.brief ? await open(path.resolve(cwd, options.brief), "r") : null;
  try {
    if (briefing && !(await briefing.stat()).isFile()) throw new Error("The briefing must be a regular file.");
    const child = spawn(launcher.command, args, {
      cwd, env: { ...env, ...key }, shell: false, windowsHide: true, stdio: [briefing?.fd ?? "inherit", "inherit", "inherit"],
    });
    return await new Promise((resolve, reject) => {
      child.once("error", () => reject(new Error("Could not start the OpenCode worker.")));
      child.once("close", code => resolve(code ?? 1));
    });
  } finally {
    await briefing?.close();
  }
}

try { process.exitCode = await run(); }
catch (error) {
  console.error(`Standalone OpenCode: ${error.message}`);
  process.exitCode = 2;
}
