// Fixed reads used by the Git admission boundary. None of these commands inspect
// working-tree content or start submodule Git processes.
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";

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
export function gitIndexHasGitlinks(gitDir, env) {
  return new Promise((resolve, reject) => {
    // The only pathspec is our constant root selector. Without it Git can silently
    // filter the listing to .git/ when core.worktree or GIT_WORK_TREE is explicit.
    const child = spawn("git", ["ls-files", "--no-recurse-submodules", "--stage", "-z", "--", ":/"], {
      cwd: gitDir, env: { ...env, GIT_LITERAL_PATHSPECS: "0" }, shell: false, windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"], timeout: 15_000, killSignal: "SIGKILL",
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
    child.on("close", code => {
      if (found || code === 0) resolve(found);
      else reject(new Error("Could not inspect Git index modes."));
    });
  });
}
