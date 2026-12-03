import { accessSync, constants, realpathSync, statSync } from "node:fs";
import path from "node:path";

export const GIT_EXECUTABLE_ENV = "CODEX_OPENCODE_GIT_EXECUTABLE";

function isFullyQualified(file) {
  return path.isAbsolute(file) && (process.platform !== "win32" || path.parse(file).root.length > 1);
}

function nativeGitPath(file) {
  if (!isFullyQualified(file) || (process.platform === "win32" && !/\.exe$/i.test(file))) return "";
  try {
    const resolved = realpathSync(file);
    if (!statSync(resolved).isFile() || (process.platform === "win32" && !/\.exe$/i.test(resolved))) return "";
    accessSync(resolved, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return resolved;
  } catch {
    return "";
  }
}

function gitInstallationCandidates(env) {
  if (process.platform === "win32") {
    const variables = new Map(Object.entries(env).map(([name, value]) => [name.toUpperCase(), value]));
    const root = path.parse(variables.get("SYSTEMROOT") || "C:\\Windows").root;
    const programDirectories = [
      variables.get("PROGRAMW6432"), variables.get("PROGRAMFILES"), variables.get("PROGRAMFILES(X86)"),
      ...(isFullyQualified(root) ? [path.join(root, "Program Files"), path.join(root, "Program Files (x86)")] : []),
    ];
    return programDirectories.filter(directory => directory && isFullyQualified(directory))
      .map(directory => path.join(directory, "Git", "cmd", "git.exe"));
  }
  if (process.platform === "darwin") {
    return ["/opt/homebrew/bin/git", "/usr/local/bin/git", "/opt/local/bin/git", "/usr/bin/git"];
  }
  return ["/usr/bin/git", "/bin/git", "/usr/local/bin/git"];
}

export function resolveTrustedGitExecutable(env = process.env) {
  const configured = env[GIT_EXECUTABLE_ENV];
  if (configured !== undefined && configured !== "") {
    const executable = nativeGitPath(String(configured));
    if (executable) return executable;
    throw new Error(`${GIT_EXECUTABLE_ENV} must name an existing, absolute Git executable.`);
  }

  for (const candidate of gitInstallationCandidates(env)) {
    const executable = nativeGitPath(candidate);
    if (executable) return executable;
  }
  throw new Error(`Trusted Git executable not found. Install Git in a standard system directory or set ${GIT_EXECUTABLE_ENV} to its absolute path.`);
}

let selection;

function selectGitExecutable() {
  try { return { path: resolveTrustedGitExecutable() }; }
  catch (error) { return { error }; }
}

export function getTrustedGitExecutable() {
  // Server startup performs its initial config read after client environment
  // settings have been applied. CLI imports alone must not select Git earlier.
  selection ??= selectGitExecutable();
  if (selection.error) throw selection.error;
  return selection.path;
}

export function isSelectedGitExecutable(command) {
  if (typeof command !== "string" || !path.isAbsolute(command)) return false;
  selection ??= selectGitExecutable();
  if (!selection.path) return false;
  const normalize = value => process.platform === "win32" ? path.normalize(value).toLowerCase() : path.normalize(value);
  return normalize(command) === normalize(selection.path);
}

export function isGitExecutable(command) {
  return /^git(?:\.exe)?$/i.test(path.basename(String(command || ""))) || isSelectedGitExecutable(command);
}
