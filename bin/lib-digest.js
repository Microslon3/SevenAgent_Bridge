// The integrity digest of the bridge's lib/ directory (log.md B-092).
//
// Since the server.js split most of the bridge lives in lib/**/*.js, which server.js imports
// statically. CODEX_OPENCODE_EXPECTED_SERVER_SHA256 hashes server.js alone, so a lib/ file
// changed after `--sync-clients` would run unnoticed. CODEX_OPENCODE_EXPECTED_LIB_SHA256 pins
// this digest next to it. One implementation for the bridge (server.js imports this file) and
// the bin/ tools, which must not import server.js: the writers (release-activate, setup), the
// readers (daily-doctor, fresh-healthcheck) and the bridge's own startup check agree byte for
// byte on what "the lib/ digest" is.
//
// Digest format: SHA-256 over the regular files under lib/, sorted by their path relative to
// the bridge root in UTF-16 code unit order (the default JavaScript sort, the same order as
// the release manifest's keys), one entry per file:
//   <relative posix path, for example lib/queue/store.js> NUL <sha256 hex of the bytes> LF
// Directories are not entries of their own (an empty directory adds nothing). A symbolic link
// or junction anywhere under lib/ (lib/ itself included) is refused, like listReleaseFiles in
// server.js: following one would digest bytes that live outside the pinned tree.
//
// B-102: the bridge also runs a few files under bin/ (server.js and lib/ import them, and the
// process supervisor is spawned for every command). They are entries of the same digest, with
// their own "bin/..." paths, when they exist next to lib/; a missing one adds nothing (the
// import would fail at startup anyway). tests/review-split-lib-pin.js checks that the import
// closure of server.js stays inside server.js, lib/** and this list.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";

const LIB_PIN_ENV = "CODEX_OPENCODE_EXPECTED_LIB_SHA256";
const SERVER_PIN_ENV = "CODEX_OPENCODE_EXPECTED_SERVER_SHA256";
const RELEASE_MANIFEST_PIN_ENV = "CODEX_OPENCODE_EXPECTED_RELEASE_MANIFEST_SHA256";
const RUNTIME_PINS_ENV = "CODEX_OPENCODE_EXPECTED_RUNTIME_SHA256";
const NATIVE_PATH_ENV = Object.freeze([
  "CODEX_OPENCODE_RUST_CORE",
  "CODEX_OPENCODE_WINDOWS_PROCESS_GUARD",
  "CODEX_OPENCODE_REDACTION_WASM",
]);
const LIB_PIN_SYNC_COMMAND = "npm run release:activate -- --sync-clients";

// The bin/ files the bridge executes at runtime (B-102): the relative-import closure of
// server.js and lib/** outside those two, plus the supervisor every command runs under.
const RUNTIME_BIN_FILES = Object.freeze([
  "bin/builder-model-fallback.js",
  "bin/direct-run-audit.js",
  "bin/fresh-healthcheck.js",
  "bin/lib-digest.js",
  "bin/main-module.js",
  "bin/opencode-v2-inventory.js",
  "bin/ops-log.js",
  "bin/plugin-manifest-paths.js",
  "bin/process-supervisor.js",
  "bin/sync-managed-runtime.js",
  "bin/worktree-links.js",
  "bridge-runtime.js",
]);

const sha256 = (content) => createHash("sha256").update(content).digest("hex");

const byPath = (left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0);

async function digestDirectory(root, directory, { npmBinLinks = false } = {}) {
  const entries = [];
  await walk(directory);
  const files = [];
  const concurrency = 16;
  if (npmBinLinks && process.platform !== "win32") {
    // Cold starts and setup hash thousands of small dependency files. Avoid a chain of
    // async operations per file on POSIX, yielding between blocks. On Windows parallel
    // reads are faster. Every verification still reads the complete tree.
    for (let index = 0; index < entries.length; index += concurrency) {
      for (const { relative, absolute, link } of entries.slice(index, index + concurrency)) {
        files.push({
          path: relative,
          sha256: sha256(link === undefined ? readFileSync(absolute) : `symlink\0${link}`),
        });
      }
      if (index + concurrency < entries.length) await yieldToEventLoop();
    }
    return files.sort(byPath);
  }
  for (let index = 0; index < entries.length; index += concurrency) {
    files.push(...await Promise.all(entries.slice(index, index + concurrency).map(async ({ relative, absolute, link }) => ({
      path: relative,
      sha256: sha256(link === undefined ? await readFile(absolute) : `symlink\0${link}`),
    }))));
  }
  return files.sort(byPath);

  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      if (entry.isSymbolicLink()) {
        // npm creates relative command shims on Unix at each dependency level. Pin the
        // link text and keep its target within this .bin directory's node_modules.
        const modules = path.dirname(current);
        if (npmBinLinks && path.basename(current) === ".bin" && path.basename(modules) === "node_modules") {
          const target = await readlink(absolute);
          const resolved = path.relative(modules, path.resolve(current, target));
          if (!path.isAbsolute(target) && resolved && !path.isAbsolute(resolved)
            && resolved.split(path.sep)[0] !== "..") {
            entries.push({ relative, link: target });
            continue;
          }
        }
        const scope = npmBinLinks ? "in node_modules" : "under lib/";
        throw new Error(`Symbolic links and junctions are not allowed ${scope}: ${relative}`);
      }
      if (entry.isDirectory()) await walk(absolute);
      else if (entry.isFile()) entries.push({ relative, absolute });
      else throw new Error(`Unsupported filesystem entry: ${relative}`);
    }
  }
}

async function readRegularFile(file) {
  for (let cursor = file; cursor !== path.dirname(cursor); cursor = path.dirname(cursor)) {
    const entry = await lstat(cursor);
    if (cursor === file ? !entry.isFile() : !entry.isDirectory()) {
      throw new Error(`Expected an unlinked file and real directories: ${file}`);
    }
  }
  return readFile(file);
}

async function dependencyDigest(root) {
  const directory = path.join(root, "node_modules");
  if (!(await lstat(directory)).isDirectory()) throw new Error("node_modules must be a real directory.");
  return libDigestOf(await digestDirectory(root, directory, { npmBinLinks: true }));
}

async function nativeDigests(env) {
  const files = {};
  for (const name of NATIVE_PATH_ENV) {
    const file = String(env[name] || "");
    if (!file) continue;
    if (!path.isAbsolute(file) || (process.platform === "win32" && name !== "CODEX_OPENCODE_REDACTION_WASM"
      && path.extname(file).toLowerCase() !== ".exe")) {
      throw new Error(`${name} must name an absolute path to the artifact.`);
    }
    try {
      files[name] = sha256(await readRegularFile(file));
    } catch (error) {
      throw new Error(`Cannot read ${name} artifact: ${error.message}`, { cause: error });
    }
  }
  return files;
}

// Setup and activation generate exactly the bindings used at cold start. A manifest already
// covers in-release dependencies and the verifier, so those need no separate profile pins.
async function buildRuntimePins(root, env = process.env) {
  const files = await nativeDigests(env);
  if (!String(env[RELEASE_MANIFEST_PIN_ENV] || "").trim()) {
    files.verifier = sha256(await readRegularFile(path.join(root, "bin", "lib-digest.js")));
    files.package = sha256(await readRegularFile(path.join(root, "package.json")));
    files.packageLock = sha256(await readRegularFile(path.join(root, "package-lock.json")));
    files.nodeModules = await dependencyDigest(root);
  }
  return JSON.stringify(files);
}

async function verifyLaunchIntegrity(root, env, { serverVerified = false } = {}) {
  await verifySourcePins(root, env, serverVerified);
  const manifest = await verifyReleaseManifest(root, env, [
    "server.js", "bridge-runtime.js", "bin/lib-digest.js", "package.json", "package-lock.json",
    "node_modules/@modelcontextprotocol/sdk/package.json", "node_modules/zod/package.json",
  ]);
  if (![SERVER_PIN_ENV, LIB_PIN_ENV, RELEASE_MANIFEST_PIN_ENV, RUNTIME_PINS_ENV]
    .some((name) => String(env[name] || "").trim())) return null;

  const pins = JSON.parse(env[RUNTIME_PINS_ENV] || "{}");
  if (!pins || Array.isArray(pins) || typeof pins !== "object"
    || Object.values(pins).some((value) => typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))) {
    throw new Error(`${RUNTIME_PINS_ENV} must contain a JSON object of SHA-256 digests.`);
  }
  const natives = await nativeDigests(env);
  for (const name of NATIVE_PATH_ENV) {
    if (natives[name] === undefined && pins[name] === undefined) continue;
    const relative = env[name] && path.relative(root, env[name]).split(path.sep).join("/");
    const expected = pins[name] ?? (relative && manifest?.[relative]);
    if (!expected || expected !== natives[name]) {
      throw new Error(`${name} does not match its pinned SHA-256 or has no pin.`);
    }
  }
  if (!manifest && env[RUNTIME_PINS_ENV]) {
    for (const [file, pin] of [["package.json", pins.package], ["package-lock.json", pins.packageLock]]) {
      if (pin !== sha256(await readRegularFile(path.join(root, file)))) {
        throw new Error(`${file} does not match ${RUNTIME_PINS_ENV}.`);
      }
    }
    if (pins.nodeModules !== await dependencyDigest(root)) throw new Error(`node_modules does not match ${RUNTIME_PINS_ENV}.`);
  }
  return manifest;
}
// Every regular file under <bridgeRoot>/lib as { path: "lib/...", sha256 }, plus the
// RUNTIME_BIN_FILES that exist, sorted. Returns null when lib/ does not exist (a bridge built
// before the split); throws for a link or an unsupported entry.
async function listLibFiles(bridgeRoot) {
  const root = path.resolve(bridgeRoot);
  const libDir = path.join(root, "lib");
  let details;
  try {
    details = await lstat(libDir);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (details.isSymbolicLink()) throw new Error(`lib/ must be a real directory, not a symbolic link or junction: ${libDir}`);
  if (!details.isDirectory()) throw new Error(`lib/ must be a directory: ${libDir}`);
  const files = [];
  files.push(...await digestDirectory(root, libDir));
  for (const relative of RUNTIME_BIN_FILES) {
    const absolute = path.join(root, ...relative.split("/"));
    let entry;
    try {
      entry = await lstat(absolute);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    if (entry.isSymbolicLink()) throw new Error(`Symbolic links and junctions are not allowed for a pinned bin/ file: ${relative}`);
    if (!entry.isFile()) throw new Error(`Unsupported filesystem entry for a pinned bin/ file: ${relative}`);
    files.push({ path: relative, sha256: sha256(await readFile(absolute)) });
  }
  return files.sort(byPath);
}

// Whether a release-manifest path is part of the lib/ digest (B-102).
function isLibDigestPath(relative) {
  return String(relative || "").startsWith("lib/") || RUNTIME_BIN_FILES.includes(String(relative || ""));
}

// The digest of a file list in the format above (also used to recompute it from a release
// manifest's lib/ entries).
function libDigestOf(files) {
  const hash = createHash("sha256");
  for (const file of files) hash.update(`${file.path}\0${file.sha256}\n`, "utf8");
  return hash.digest("hex");
}

// { sha256, fileCount, files } for <bridgeRoot>/lib, or null when there is no lib/.
async function libDigest(bridgeRoot) {
  const files = await listLibFiles(bridgeRoot);
  if (!files) return null;
  return { sha256: libDigestOf(files), fileCount: files.length, files };
}

// The startup rule, shared by the bridge (verifyReleaseIntegrity), the doctor and the fresh
// health check. Returns "" when lib/ is acceptable for this environment, else the reason.
//   - lib pin set: lib/ must exist and match it.
//   - lib pin unset, server pin set, no release manifest pin, lib/ present: refused. That is a
//     working tree (or a server-pinned release) whose lib/ nobody pinned, exactly the drift
//     the pins exist to catch, so it fails closed.
//   - release manifest pin set: the manifest already hashes every shipped file, lib/ included,
//     so the lib pin is checked when present but never required in its place.
//   - neither pin: development and self-tests; lib/ is not even read.
async function libPinError(bridgeRoot, env = process.env) {
  const expected = String(env[LIB_PIN_ENV] || "").trim().toLowerCase();
  const serverPinned = Boolean(String(env[SERVER_PIN_ENV] || "").trim());
  const manifestPinned = Boolean(String(env[RELEASE_MANIFEST_PIN_ENV] || "").trim());
  if (!expected && !(serverPinned && !manifestPinned)) return "";
  if (expected && !/^[a-f0-9]{64}$/.test(expected)) return `${LIB_PIN_ENV} must be a SHA-256 hex digest (64 hex characters).`;
  const libDir = path.join(path.resolve(bridgeRoot), "lib");
  let digest;
  try {
    digest = await libDigest(bridgeRoot);
  } catch (error) {
    return `The lib/ digest could not be computed: ${error?.message || error}`;
  }
  if (expected) {
    if (!digest) return `${LIB_PIN_ENV} is set, but ${libDir} does not exist; run ${LIB_PIN_SYNC_COMMAND} to re-pin the tree the entry runs.`;
    if (digest.sha256 !== expected) {
      return `lib/ does not match ${LIB_PIN_ENV}. Expected ${expected}, got ${digest.sha256} (${digest.fileCount} files in ${libDir}). Review the change, then run ${LIB_PIN_SYNC_COMMAND}.`;
    }
    return "";
  }
  if (digest) {
    return `${SERVER_PIN_ENV} pins server.js, but ${LIB_PIN_ENV} is not set although ${libDir} exists: the bridge's lib/ modules would run unverified. Run ${LIB_PIN_SYNC_COMMAND} to pin them.`;
  }
  return "";
}

async function listReleaseFiles(root, current = root) {
  const files = [];
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const absolute = path.join(current, entry.name);
    const relative = path.relative(root, absolute).replace(/\\/g, "/");
    if (entry.isSymbolicLink()) {
      throw new Error(`Bridge release integrity check failed. Symbolic links and junctions are not allowed: ${relative}`);
    }
    if (entry.isDirectory()) {
      files.push(...await listReleaseFiles(root, absolute));
    } else if (entry.isFile()) {
      files.push(relative);
    } else {
      throw new Error(`Bridge release integrity check failed. Unsupported filesystem entry: ${relative}`);
    }
  }
  return files;
}

async function verifyReleaseManifest(releaseRoot, env = process.env, requiredFiles = []) {
  const expectedManifestHash = String(env[RELEASE_MANIFEST_PIN_ENV] || "").trim().toLowerCase();
  if (!expectedManifestHash) {
    return null;
  }
  if (!/^[a-f0-9]{64}$/.test(expectedManifestHash)) {
    throw new Error("Bridge release integrity check failed. CODEX_OPENCODE_EXPECTED_RELEASE_MANIFEST_SHA256 must be a SHA-256 hex digest.");
  }

  const resolvedReleaseRoot = path.resolve(releaseRoot);
  const releaseRootDetails = await lstat(resolvedReleaseRoot);
  // B-203: ancestors are lstat-walked instead of comparing realpath() with the given path;
  // realpath also expands Windows 8.3 short names (C:\Users\RUNNER~1 on a GitHub runner).
  let linkedAncestor = false;
  for (let cursor = path.dirname(resolvedReleaseRoot); path.dirname(cursor) !== cursor; cursor = path.dirname(cursor)) {
    if ((await lstat(cursor)).isSymbolicLink()) { linkedAncestor = true; break; }
  }
  if (releaseRootDetails.isSymbolicLink() || !releaseRootDetails.isDirectory() || linkedAncestor) {
    throw new Error("Bridge release integrity check failed. The release root and its ancestors must be real directories, not symbolic links or junctions.");
  }

  const manifestPath = path.join(resolvedReleaseRoot, "release-manifest.json");
  const manifestContent = await readRegularFile(manifestPath);
  const actualManifestHash = createHash("sha256").update(manifestContent).digest("hex");
  if (actualManifestHash !== expectedManifestHash) {
    throw new Error(`Bridge release manifest integrity check failed. Expected ${expectedManifestHash}, got ${actualManifestHash}.`);
  }

  let manifest;
  try {
    manifest = JSON.parse(manifestContent.toString("utf8"));
  } catch (error) {
    throw new Error(`Bridge release manifest is invalid JSON: ${error.message || String(error)}`);
  }
  if (manifest?.version !== 1 || !manifest.files || typeof manifest.files !== "object" || Array.isArray(manifest.files)) {
    throw new Error("Bridge release manifest must contain version 1 and a files object.");
  }

  const expectedFiles = Object.keys(manifest.files).sort();
  for (const required of requiredFiles) {
    if (!expectedFiles.includes(required)) {
      throw new Error(`Bridge release manifest is missing required file: ${required}`);
    }
  }
  for (const relative of expectedFiles) {
    if (!relative || path.isAbsolute(relative) || relative.includes("\\") || relative.split("/").includes("..") || !/^[a-f0-9]{64}$/.test(String(manifest.files[relative] || ""))) {
      throw new Error(`Bridge release manifest contains an unsafe or invalid entry: ${JSON.stringify(relative)}`);
    }
  }

  const actualFiles = (await listReleaseFiles(resolvedReleaseRoot)).filter((file) => file !== "release-manifest.json").sort();
  if (actualFiles.length !== expectedFiles.length || actualFiles.some((file, index) => file !== expectedFiles[index])) {
    throw new Error("Bridge release contents do not exactly match release-manifest.json; unexpected or missing files were detected.");
  }

  const concurrency = 16;
  for (let index = 0; index < expectedFiles.length; index += concurrency) {
    await Promise.all(expectedFiles.slice(index, index + concurrency).map(async (relative) => {
      const actual = sha256(await readFile(path.join(resolvedReleaseRoot, ...relative.split("/"))));
      if (actual !== manifest.files[relative]) {
        throw new Error(`Bridge release file integrity check failed for ${relative}.`);
      }
    }));
  }
  return manifest.files;
}

async function verifySourcePins(root, env, serverVerified) {
  const expected = String(env[SERVER_PIN_ENV] || "").trim().toLowerCase();
  // The module's own file, never argv[1]: imported (the self-test suite) argv[1] is the
  // importer, and ESM has no __filename, so an empty argv[1] threw a ReferenceError.
  const serverPath = path.join(root, "server.js");
  if (expected && !serverVerified) {
    const actual = sha256(await readRegularFile(serverPath));
    if (actual !== expected) {
      // B-104: the message names the file and the remedy; it is the only trace a client sees.
      throw new Error(`Bridge release integrity check failed. Expected ${expected}, got ${actual}. server.js (${serverPath}) does not match CODEX_OPENCODE_EXPECTED_SERVER_SHA256: the bridge was updated after the clients were pinned. Review the change, then run npm run release:activate -- --sync-clients and restart the clients.`);
    }
  }
  // B-092: since the split server.js imports most of the bridge from lib/, so the server pin
  // alone no longer covers the code that runs. CODEX_OPENCODE_EXPECTED_LIB_SHA256 pins lib/
  // (bin/lib-digest.js); a server-pinned entry without it fails closed, a manifest-pinned
  // release is covered by its manifest, and with neither pin nothing is checked.
  const libError = await libPinError(root, env);
  if (libError) {
    throw new Error(`Bridge release integrity check failed. ${libError}`);
  }
}

export {
  LIB_PIN_ENV,
  LIB_PIN_SYNC_COMMAND,
  RUNTIME_PINS_ENV,
  RUNTIME_BIN_FILES,
  buildRuntimePins,
  isLibDigestPath,
  libDigest,
  libDigestOf,
  libPinError,
  listLibFiles,
  listReleaseFiles,
  verifyLaunchIntegrity,
  verifyReleaseManifest,
};
