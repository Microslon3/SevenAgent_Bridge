import assert from "node:assert/strict";
import { mkdir, mkdtemp, lstat, writeFile, readFile, readdir, link, symlink, rename, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DEFAULT_FORBIDDEN_EDIT_PATHS } from "../lib/scope-contract.js";
import { projectReadScope, repositoryReadPolicy, repositoryReadToolsAllowed, repositoryWriterPolicy, scopedReadPolicy, verifyRepositoryReader, verifyRepositoryWriter, verifyScopedReader } from "../lib/scoped-read.js";

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "bridge-scoped-read-")));
  t.after(() => rm(root, { force: true, recursive: true }));
  const source = path.join(root, "source");
  const dest = path.join(root, "workspace");
  await mkdir(path.join(source, "src"), { recursive: true });
  await mkdir(dest);
  await writeFile(path.join(source, "src", "allowed.txt"), "latest working tree bytes\n");
  await writeFile(path.join(source, "src", "other.txt"), "unlisted marker\n");
  await writeFile(path.join(source, "AGENTS.md"), "implicit instructions\n");
  const options = {
    forbidden: () => false,
    maxFiles: 10,
    maxBytes: 120,
    assertNoLinkedPath: async file => {
      for (let cursor = file; cursor !== source; cursor = path.dirname(cursor)) {
        if ((await lstat(cursor)).isSymbolicLink()) throw new Error("Linked scope input.");
      }
    },
  };
  return { root, source, dest, options };
}

test("scope projection copies current file bytes and preserves only approved relative names", async t => {
  const { source, dest, options } = await fixture(t);
  const scope = await projectReadScope(source, dest, ["src/allowed.txt"], options);
  assert.deepEqual(scope, [path.join("src", "allowed.txt")]);
  assert.deepEqual(await readdir(dest), ["src"]);
  assert.deepEqual(await readdir(path.join(dest, "src")), ["allowed.txt"]);
  assert.equal(await readFile(path.join(dest, ...scope), "utf8"), "latest working tree bytes\n");
});

test("scope projection fails closed on parent paths, control files, filters and bounds", async t => {
  const { source, dest, options } = await fixture(t);
  for (const files of [[], [".."], ["src/*"], ["AGENTS.md"], ["src"], ["src/absent.txt"], ["src/file.txt:stream"]]) {
    await assert.rejects(projectReadScope(source, dest, files, options));
  }
  await assert.rejects(projectReadScope(source, dest, ["src/allowed.txt"], { ...options, forbidden: () => true }), /scope.forbidden/);
  await assert.rejects(projectReadScope(source, dest, ["src/allowed.txt"], { ...options, maxBytes: 1 }), /byte limit/);
  assert.deepEqual(await readdir(dest), []);
});

test("scope projection rejects junction ancestors and hard-linked files", async t => {
  const { root, source, dest, options } = await fixture(t);
  const outside = path.join(root, "outside");
  await mkdir(outside);
  await writeFile(path.join(outside, "hidden.txt"), "outside marker");
  await symlink(outside, path.join(source, "alias"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(projectReadScope(source, dest, ["alias/hidden.txt"], options), /Linked scope input/);
  await link(path.join(outside, "hidden.txt"), path.join(source, "hard.txt"));
  await assert.rejects(projectReadScope(source, dest, ["hard.txt"], options), /ordinary files/);
  assert.deepEqual(await readdir(dest), []);
});

test("scope projection refuses a file replaced after opening the approved path", async t => {
  const { source, dest, options } = await fixture(t);
  let pathChecks = 0;
  await assert.rejects(projectReadScope(source, dest, ["src/allowed.txt"], {
    ...options,
    assertNoLinkedPath: async file => {
      await options.assertNoLinkedPath(file);
      if (++pathChecks === 2) {
        await rename(file, path.join(source, "src", "old.txt"));
        await writeFile(file, "unlisted replacement bytes\n");
      }
    },
  }), /file changed while opening/);
  assert.equal(pathChecks, 2);
  assert.deepEqual(await readdir(dest), []);
});

test("effective reader attestation rejects later rules, model drift and missing file permissions", () => {
  const files = [path.join("src", "allowed.txt")];
  const scoped = scopedReadPolicy(files);
  assert.deepEqual(scoped, { "*": "deny", read: { [files[0]]: "allow" } });
  const expected = { mode: "all", provider: "opencode", model: "fixture" };
  const effective = { name: "explore", mode: "all", model: { providerID: "opencode", modelID: "fixture" },
    tools: { read: true, bash: false }, permission: [{ permission: "bash", pattern: "*", action: "allow" },
      { permission: "*", pattern: "*", action: "deny" },
      { permission: "read", pattern: "src/allowed.txt", action: "allow" }] };
  assert.equal(verifyScopedReader(effective, "explore", expected, files), true);
  assert.equal(verifyScopedReader({ ...effective, mode: "subagent" }, "explore", expected, files), false);
  assert.equal(verifyScopedReader({ ...effective, permission: effective.permission.slice(0,-1) }, "explore", expected, files), false);
  assert.equal(verifyScopedReader({ ...effective, permission: [...effective.permission, effective.permission[0]] }, "explore", expected, files), false);
  assert.equal(verifyScopedReader({ ...effective, tools: { read: true, bash: true } }, "explore", expected, files), false);
  const output = { permission: "external_directory", action: "allow", pattern: "/profile/opencode/tool-output/*" };
  const declaredOutput = { ...effective, permission: [...effective.permission, output] };
  assert.equal(verifyScopedReader(declaredOutput, "explore", expected, files, output.pattern), true);
  assert.equal(verifyScopedReader(declaredOutput, "explore", expected, files, "/different/path/*"), false);
});

test("repository reader attestation allows only read and search with no external directory access", () => {
  assert.deepEqual(repositoryReadPolicy(), { "*": "deny", read: "allow", glob: "allow", grep: "allow" });
  const expected = { mode: "all", provider: "route", model: "fixture" };
  const effective = { name: "explore", mode: "all", model: { providerID: "route", modelID: "fixture" },
    tools: { read: true, glob: true, grep: true, bash: false }, permission: [
      { permission: "*", pattern: "*", action: "deny" },
      ...["read", "glob", "grep"].map(permission => ({ permission, pattern: "*", action: "allow" })),
    ] };
  assert.equal(verifyRepositoryReader(effective, "explore", expected), true);
  assert.equal(verifyRepositoryReader({ ...effective, tools: { ...effective.tools, bash: true } }, "explore", expected), false);
  assert.equal(verifyRepositoryReader({ ...effective, tools: { ...effective.tools, grep: false } }, "explore", expected), false);
  assert.equal(verifyRepositoryReader({ ...effective, permission: [...effective.permission,
    { permission: "external_directory", pattern: "*", action: "allow" }] }, "explore", expected), false);
  assert.equal(verifyRepositoryReader({ ...effective, permission: [...effective.permission,
    { permission: "edit", pattern: "*", action: "allow" }] }, "explore", expected), false);
});

test("the original role must permit each repository read tool without a later restriction", () => {
  const tools = { read: true, glob: true, grep: true };
  const rule = (permission, pattern, action) => ({ permission, pattern, action });
  const allow = rule("*", "*", "allow");
  assert.equal(repositoryReadToolsAllowed({ tools, permission: [allow, rule("bash", "*", "deny")] }), true);
  assert.equal(repositoryReadToolsAllowed({ tools, permission: [allow, rule("read", "*.secret", "deny")] }), false);
  assert.equal(repositoryReadToolsAllowed({ tools, permission: [allow, rule("g*", "*", "ask")] }), false);
  assert.equal(repositoryReadToolsAllowed({ tools, permission: [allow, rule("*", "*", "deny")] }), false);
  assert.equal(repositoryReadToolsAllowed({ tools: { ...tools, grep: false }, permission: [allow] }), false);
});

test("writer attestation preserves protected edits and restrictive source read rules", () => {
  const rule = (permission, pattern, action) => ({ permission, pattern, action });
  const tools = { read: true, glob: true, grep: true, edit: true, write: true, bash: false };
  const edit = { "*": "allow", ...Object.fromEntries(DEFAULT_FORBIDDEN_EDIT_PATHS.map(pattern => [pattern, "deny"])) };
  const source = [rule("*", "*", "allow"), rule("read", "*.env", "ask"), rule("read", "private/**", "deny"),
    ...Object.entries(edit).map(([pattern, action]) => rule("edit", pattern, action))];
  const policy = repositoryWriterPolicy({ tools, permission: source });
  assert.deepEqual(policy, { "*": "deny", read: { "*": "allow", "*.env": "deny", "private/**": "deny" },
    glob: { "*": "allow" }, grep: { "*": "allow" }, edit });
  assert.equal(repositoryWriterPolicy({ tools, permission: source.slice(0, -1) }), null);
  assert.equal(repositoryWriterPolicy({ tools, permission: [...source, rule("*", "*", "allow")] }), null);
  assert.equal(repositoryWriterPolicy({ tools, permission: [...source, rule("ed*", "*", "allow")] }), null);
  assert.equal(repositoryWriterPolicy({ tools: { ...tools, write: false }, permission: source }), null);

  const expected = { mode: "all", provider: "route", model: "fixture" };
  const effective = { name: "builder", mode: "all", model: { providerID: "route", modelID: "fixture" }, tools,
    permission: [rule("*", "*", "deny"), ...Object.entries(policy).slice(1).flatMap(([permission, rules]) =>
      Object.entries(rules).map(([pattern, action]) => rule(permission, pattern, action)))] };
  assert.equal(verifyRepositoryWriter(effective, "builder", expected, policy), true);
  assert.equal(verifyRepositoryWriter({ ...effective, tools: { ...tools, bash: true } }, "builder", expected, policy), false);
  assert.equal(verifyRepositoryWriter({ ...effective, permission: effective.permission.slice(0, -1) }, "builder", expected, policy), false);
});
