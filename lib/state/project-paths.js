import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function projectStatePaths(home, project) {
  const resolvedProject = path.resolve(project);
  const identity = process.platform === "win32" ? resolvedProject.toLowerCase() : resolvedProject;
  const base = path.join(home, ".sevenagent-bridge");
  const stateDir = path.join(base, createHash("sha256").update(identity).digest("hex"));
  return {
    base, stateDir,
    opencodeDataHome: path.join(stateDir, "opencode-data"),
    opencodeStateHome: path.join(stateDir, "opencode-state"),
    opencodeCacheHome: path.join(stateDir, "opencode-cache"),
  };
}

export const lstatIfPresent = file => lstat(file).catch(error => {
  if (error.code === "ENOENT") return null;
  throw error;
});

export async function assertUnlinkedStatePath(target) {
  const resolved = path.resolve(target);
  let cursor = path.parse(resolved).root;
  for (const part of path.relative(cursor, resolved).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    const details = await lstatIfPresent(cursor);
    if (!details) return;
    if (details.isSymbolicLink()) throw new Error("Project state path must not use a link or junction.");
    if (cursor !== resolved && !details.isDirectory()) throw new Error("Project state path needs directory components.");
  }
}

function contains(root, child) {
  const relative = path.relative(root, child);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function canonicalDestination(target) {
  const details = await lstatIfPresent(target);
  if (details) return realpath(target);
  const parent = path.dirname(target);
  return path.join(await canonicalDestination(parent), path.basename(target));
}

export async function assertProjectStatePlacement(project, { stateDir, opencodeDataHome, opencodeStateHome, opencodeCacheHome }, runGit) {
  const checkouts = new Set([await realpath(project)]);
  // A selected subdirectory may sit inside a checkout, including a linked worktree.
  for (let directory = project; ; directory = path.dirname(directory)) {
    const gitMarker = path.join(directory, ".git");
    if (await lstatIfPresent(gitMarker)) {
      await assertUnlinkedStatePath(gitMarker);
      const { exitCode, stdout } = await runGit(["worktree", "list", "--porcelain", "-z"], directory);
      if (exitCode !== 0 || !stdout.startsWith("worktree ")) throw new Error("Could not verify where this project's Git worktrees are located.");
      for (const record of stdout.split("\0")) {
        if (!record.startsWith("worktree ")) continue;
        const worktree = record.slice("worktree ".length);
        if (!path.isAbsolute(worktree)) throw new Error("Git reported an invalid worktree location.");
        checkouts.add(await canonicalDestination(path.resolve(worktree)));
      }
    }
    if (path.dirname(directory) === directory) break;
  }
  const managedWorktrees = path.join(stateDir, "worktrees");
  await assertUnlinkedStatePath(managedWorktrees);
  const canonicalWorktrees = await canonicalDestination(managedWorktrees);
  for (const target of [stateDir, opencodeDataHome, opencodeStateHome, opencodeCacheHome]) {
    await assertUnlinkedStatePath(target);
    const canonical = await canonicalDestination(target);
    // Managed worktrees are siblings of private data under this state root.
    if ([...checkouts].some(checkout => contains(checkout, canonical)
      || (contains(canonical, checkout) && !contains(canonicalWorktrees, checkout)))) {
      throw new Error("Project state and OpenCode data must be outside the checkout and its Git worktrees.");
    }
  }
}

const windowsPrivateAcl = String.raw`
$ErrorActionPreference = 'Stop'
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User
$root = $env:SEVENAGENT_PROJECT_ACL_PATH
$attributes = [System.IO.File]::GetAttributes($root)
if (($attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { exit 1 }
if ($env:SEVENAGENT_PROJECT_ACL_INITIALIZE -eq '1') {
  $acl = [System.IO.Directory]::GetAccessControl($root)
  $owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier])
  # Elevated Windows tokens may default new objects to a group owner.
  # Initialize only a directory just created by this process, with a matching token owner.
  if ($owner -ne $sid -and $owner -ne $identity.Owner) { exit 1 }
  if ($owner -ne $sid) { $acl.SetOwner($sid) }
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($entry in @($acl.Access)) { $acl.RemoveAccessRuleSpecific($entry) }
  $inherit = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
  $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', $inherit, 'None', 'Allow')
  $acl.SetAccessRule($rule)
  [System.IO.Directory]::SetAccessControl($root, $acl)
}
$acl = [System.IO.Directory]::GetAccessControl($root)
if ($acl.GetOwner([System.Security.Principal.SecurityIdentifier]) -ne $sid) { exit 1 }
$rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
if ($rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid -or $rules[0].AccessControlType -ne 'Allow') { exit 1 }
$required = [System.Security.AccessControl.FileSystemRights]::FullControl
$inherit = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
if (($rules[0].FileSystemRights -band $required) -ne $required -or $rules[0].InheritanceFlags -ne $inherit -or $rules[0].PropagationFlags -ne 'None') { exit 1 }
`;

export async function checkPrivateProjectDirectory(directory, create = false, { exclusive = false } = {}) {
  await assertUnlinkedStatePath(directory);
  let created = false;
  if (create) {
    try { await mkdir(directory, { mode: 0o700 }); created = true; }
    catch (error) { if (error.code !== "EEXIST" || exclusive) throw error; }
  }
  const details = await lstatIfPresent(directory);
  if (!details && !create) return false;
  if (!details?.isDirectory() || details.isSymbolicLink()) throw new Error("Project state root must be a regular directory.");
  if (process.platform !== "win32") {
    if (details.uid !== process.getuid() || (details.mode & 0o777) !== 0o700) throw new Error("Project state directory must be owned by the current user with mode 0700.");
    return true;
  }
  const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (!path.isAbsolute(powershell)) throw new Error("Could not locate Windows PowerShell to verify project state permissions.");
  try {
    await execFileAsync(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(windowsPrivateAcl, "utf16le").toString("base64")], {
      env: { ...process.env, SEVENAGENT_PROJECT_ACL_PATH: directory, SEVENAGENT_PROJECT_ACL_INITIALIZE: created ? "1" : "0" },
      timeout: 15_000, windowsHide: true,
    });
  } catch { throw new Error("Project state directory must have a Windows ACL granting access only to the current user."); }
  return true;
}

export async function assertConfiguredProjectState(env = process.env) {
  const project = env.CODEX_OPENCODE_PROJECT_DIR;
  if (!project) return;
  if (!path.isAbsolute(project)) throw new Error("The registered Bridge project must have an absolute path.");
  const home = (process.platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME) || homedir();
  const paths = projectStatePaths(home, await realpath(project));
  const bindings = { CODEX_OPENCODE_STATE_DIR: paths.stateDir, XDG_DATA_HOME: paths.opencodeDataHome,
    XDG_STATE_HOME: paths.opencodeStateHome, XDG_CACHE_HOME: paths.opencodeCacheHome };
  if (Object.entries(bindings).some(([name, value]) => !path.isAbsolute(env[name] || "") || path.relative(value, env[name]) !== "")) {
    throw new Error("The registered Bridge project has unexpected private state paths. Run project setup again for this checkout.");
  }
  const { runTrustedGit } = await import("../git-control.js");
  await assertProjectStatePlacement(project, paths, runTrustedGit);
  for (const file of [path.join(paths.stateDir, "queue-request.key"),
    ...["auth.json", "opencode.db", "opencode.db-wal", "opencode.db-shm"].map(name => path.join(paths.opencodeDataHome, "opencode", name))]) {
    await assertUnlinkedStatePath(file);
  }
  if (!await checkPrivateProjectDirectory(paths.base) || !await checkPrivateProjectDirectory(paths.stateDir)) {
    throw new Error("The registered Bridge project is missing its private state root. Run project setup again for this checkout.");
  }
}
