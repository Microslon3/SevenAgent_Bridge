// Parity between the JavaScript path/Scope Contract rules and the native bridge core.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createPathScopeNative } from "../lib/path-scope-native.js";
import {
  findSerialOnlyMatches,
  normalizeScopeContract,
} from "../lib/scope-contract.js";
import {
  isWithinAnyPath,
  mergePathLists,
  normalizeLockPath,
  normalizeLockPathList,
  normalizeLockPathListForCwd,
  filesystemCaseModeForRoot,
  overlaps,
  unsafeChangedFiles,
} from "../lib/paths.js";

const suffix = process.platform === "win32" ? ".exe" : "";
const rustCore = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + suffix, import.meta.url));

const request = value => {
  const result = spawnSync(rustCore, ["--path-scope-v1"], {
    input: JSON.stringify(value), encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};

const native = createPathScopeNative({ runNativeCore: async (_operation, input) => request(JSON.parse(input)) });

test("normalization, glob matching and overlaps agree with JavaScript", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-path-scope-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "app", "[slug]"), { recursive: true });
  await writeFile(path.join(root, "app", "[slug]", "page.tsx"), "fixture");
  await mkdir(path.join(root, "src", "deep"), { recursive: true });
  await writeFile(path.join(root, "src", "a.txt"), "fixture");

  const paths = ["src\\a.js", "./src//b.js", "src/**", "/", ".", "C:\\", "**/secrets/**"];
  const normalized = request({ operation: "normalizePaths", values: paths });
  assert.deepEqual(normalized.paths, normalizeLockPathList(paths));
  // Drive-root and POSIX-root spellings need the operating system's path.resolve
  // semantics; the native route intentionally falls back to JavaScript for them.
  const cwdPaths = paths.filter(value => value !== "C:\\" && value !== "/");
  const cwdNormalized = request({
    operation: "normalizePaths", values: cwdPaths, cwd: root,
    caseMode: filesystemCaseModeForRoot(root),
  });
  assert.deepEqual(cwdNormalized.paths, normalizeLockPathListForCwd(cwdPaths, root));

  for (const [file, allowed] of [
    ["src/a.txt", ["src"]],
    ["src/deep/a.txt", ["src/*"]],
    ["src/a.txt", ["src/**"]],
    ["app/[slug]/page.tsx", ["app/[slug]"]],
    ["app/other/page.tsx", ["app/[slug]"]],
    ["deep/.env", ["**/.env"]],
    ["**/secrets/**", ["**/secrets/**"]],
  ]) {
    assert.equal(await native.isWithinAnyPath({ file, allowedPaths: allowed, cwd: root }),
      isWithinAnyPath(file, allowed, root), `${file} against ${allowed}`);
  }
  for (const [left, right] of [
    [["src"], ["src/a.txt"]],
    [["src/a.txt"], ["src/b.txt"]],
    [["./"], ["."]],
    [["app/[slug]"], ["app/[slug]/page.tsx"]],
  ]) {
    assert.deepEqual(await native.overlaps({ pathsA: left, pathsB: right, cwd: root }),
      overlaps(left, right, root));
  }
});

test("unsafe changed files and serial-only matches agree with JavaScript", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-path-scope-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "src", "deep"), { recursive: true });
  await writeFile(path.join(root, "src", "a.txt"), "fixture");
  await writeFile(path.join(root, "package.json"), "{}");
  const changed = ["src/a.txt", "src/deep/x.txt", "docs/readme.md", "package.json", ".env"];
  const allowed = ["src/**", "docs"];
  assert.deepEqual(await native.unsafeChangedFiles({ changedFiles: changed, allowedPaths: allowed, cwd: root }),
    unsafeChangedFiles(changed, allowed, root));
  const serial = ["src/deep", "package.json"];
  assert.deepEqual(await native.findSerialOnlyMatches({ paths: changed, serialPaths: serial, cwd: root }),
    findSerialOnlyMatches(changed, serial, root));
  const empty = ["package.json", "src/a.txt"];
  assert.deepEqual(await native.findSerialOnlyMatches({ paths: empty, serialPaths: [], cwd: root }),
    findSerialOnlyMatches(empty, [], root));
});

test("group assessment matches the JavaScript group report inputs", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-path-scope-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "src"), { recursive: true });
  await writeFile(path.join(root, "src", "a.txt"), "fixture");
  const lockPlans = [
    { lockType: "write", allowedEdits: ["src"], forbiddenEdits: [".env"], sharedFiles: ["package.json"], serialOnly: [] },
    { lockType: "read", allowedEdits: [], forbiddenEdits: ["docs/private"], sharedFiles: [] },
  ];
  const changed = ["src/a.txt", "src/deep/x.txt", "docs/private/secret.txt", ".env", "package.json", "README.md"];
  const writePlans = lockPlans.filter(plan => plan.lockType === "write");
  const allowed = writePlans.flatMap(plan => plan.allowedEdits);
  const forbidden = lockPlans.flatMap(plan => plan.forbiddenEdits.concat(plan.sharedFiles));
  const serial = lockPlans.flatMap(plan => plan.serialOnly || []);
  const expected = normalizeLockPathList([
    ...(writePlans.length ? unsafeChangedFiles(changed, allowed, root) : changed),
    ...changed.filter(file => isWithinAnyPath(file, forbidden, root)),
    ...findSerialOnlyMatches(changed, serial, root),
  ]);
  const outcome = await native.assessGroupScope({ cwd: root, changedFiles: changed, lockPlans });
  assert.deepEqual(outcome.disallowedFiles, expected);
  assert.deepEqual(outcome.serialOnlyMatches, findSerialOnlyMatches(changed, serial, root));
});

test("Scope Contract path normalization agrees with normalizeScopeContract", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-path-scope-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "src"), { recursive: true });
  const raw = {
    agent: " builder ",
    role: " owner ",
    mode: "Write",
    scope: { read: ["src\\a.js"], write: ["src/b.js"], forbidden: ["secrets"] },
    read: ["src/c.js"],
    allowedEdits: ["./src/d.js"],
    shared: ["package.json"],
    serialOnly: ["src/**"],
    validationCommand: " npm test ",
    validation: { readOnlyMustNotChangeFiles: false },
    timeoutMs: 1000,
    timeoutPolicy: { readOnlyTimeoutMs: 2000, writeTimeoutMs: 3000 },
  };
  const expected = normalizeScopeContract({ agent: "builder", cwd: root, scopeContract: raw });
  const actual = await native.normalizeContract(raw, { cwd: root });
  for (const key of ["agent", "role", "mode", "scope", "allowedEdits", "shared", "serialOnly", "validation", "timeoutMs", "timeoutPolicy", "validationCommand"]) {
    assert.deepEqual(actual[key], expected[key], key);
  }
});

test("native module exposes a fallback when the core is unavailable", async () => {
  const fallback = createPathScopeNative({ runNativeCore: async () => null });
  assert.equal(await fallback.assessGroupScope({ cwd: "", changedFiles: [], lockPlans: [] }), undefined);
});

test("mergePathLists and native normalization stay aligned", () => {
  const merged = mergePathLists(["src\\a.js", "./src//b.js", "src/a.js"], ["docs"]);
  assert.deepEqual(request({ operation: "normalizePaths", values: merged }).paths, normalizeLockPathList(merged));
  assert.equal(normalizeLockPath("src/**"), "src");
});
