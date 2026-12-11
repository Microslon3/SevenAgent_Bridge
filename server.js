import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The Node executable, this launcher and the profile holding the pins are the trust root.
const serverPath = fileURLToPath(import.meta.url);
const root = path.dirname(serverPath);
const manifestPin = String(process.env.CODEX_OPENCODE_EXPECTED_RELEASE_MANIFEST_SHA256 || "").trim().toLowerCase();
const profilePins = process.env.CODEX_OPENCODE_EXPECTED_RUNTIME_SHA256;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function checkedBytes(relative) {
  const file = path.join(root, relative);
  for (let cursor = file; cursor !== path.dirname(cursor); cursor = path.dirname(cursor)) {
    const entry = await lstat(cursor);
    if (cursor === file ? !entry.isFile() : !entry.isDirectory()) {
      throw new Error(`Expected an unlinked file and real directories: ${relative}`);
    }
  }
  return readFile(file);
}

async function preflight() {
  const serverPin = String(process.env.CODEX_OPENCODE_EXPECTED_SERVER_SHA256 || "").trim().toLowerCase();
  const libPin = String(process.env.CODEX_OPENCODE_EXPECTED_LIB_SHA256 || "").trim();
  if (serverPin) {
    const actual = sha256(await checkedBytes("server.js"));
    if (serverPin !== actual) {
      throw new Error(`Expected ${serverPin}, got ${actual}. server.js (${serverPath}) does not match CODEX_OPENCODE_EXPECTED_SERVER_SHA256. Review the change, then run npm run release:activate -- --sync-clients.`);
    }
  }
  if (!manifestPin && profilePins && !serverPin) {
    throw new Error("CODEX_OPENCODE_EXPECTED_SERVER_SHA256 is missing from the pinned profile.");
  }
  if ((serverPin || libPin) && !manifestPin && !profilePins) {
    throw new Error("CODEX_OPENCODE_EXPECTED_RUNTIME_SHA256 is missing. Review the installation, then run npm run release:activate -- --sync-clients.");
  }
  let verifierPin;
  if (manifestPin) {
    const bytes = await checkedBytes("release-manifest.json");
    if (sha256(bytes) !== manifestPin) throw new Error("Bridge release manifest integrity check failed.");
    verifierPin = JSON.parse(bytes)?.files?.["bin/lib-digest.js"];
  } else if (profilePins) {
    verifierPin = JSON.parse(profilePins)?.verifier;
  }

  if ((manifestPin || profilePins)
    && (!/^[a-f0-9]{64}$/.test(verifierPin) || sha256(await checkedBytes("bin/lib-digest.js")) !== verifierPin)) {
    throw new Error("bin/lib-digest.js does not match the pinned SHA-256.");
  }
  const { verifyLaunchIntegrity } = await import("./bin/lib-digest.js");
  return verifyLaunchIntegrity(root, process.env, { serverVerified: Boolean(serverPin) });
}

async function runGuard(executable) {
  const child = spawn(executable, ["--bridge-stdio", "--", process.execPath, serverPath], {
    stdio: "inherit", windowsHide: true,
  });
  const stop = () => child.kill();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    process.exitCode = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => resolve(code ?? 1));
    });
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

async function launch() {
  const normalize = (file) => process.platform === "win32" ? file.toLowerCase() : file;
  const argvPath = process.argv[1];
  const entry = argvPath && (await realpath(argvPath).catch(() => realpath(`${argvPath}.js`).catch(() => "")));
  const asMain = Boolean(entry) && normalize(entry) === normalize(await realpath(serverPath));
  let manifest;
  try {
    manifest = await preflight();
  } catch (error) {
    if (!asMain) throw error;
    const message = error.message.startsWith("Bridge release integrity check failed.")
      ? error.message : `Bridge release integrity check failed. ${error.message}`;
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
    return {};
  }

  const guard = process.env.CODEX_OPENCODE_WINDOWS_PROCESS_GUARD;
  if (asMain && process.platform === "win32" && (profilePins || manifestPin) && guard
    && !process.env.SEVENAGENT_BRIDGE_DRAIN_ID && process.argv.length === 2) {
    await runGuard(guard);
    return {};
  }
  const runtime = await import("./bridge-runtime.js");
  if (asMain) await runtime.runBridgeCli(manifest);
  return runtime;
}

export const { __selfTest, queueWorkerApi } = await launch();
