import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { selectSanitizedOpenCodeAuth } from "../lib/sanitized-opencode-auth.js";

const api = key => ({ type: "api", key });
const optIn = { OPENAI_API_KEY: "fixture-environment", DEEPSEEK_API_KEY: "fixture-unrelated",
  CODEX_OPENCODE_PASSTHROUGH_ENV: "OPENAI_API_KEY,DEEPSEEK_API_KEY", CODEX_OPENCODE_ALLOW_SENSITIVE_ENV: "true" };

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "bridge-sanitized-auth-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const primary = path.join(root, "standard", "opencode");
  const named = path.join(root, "named", "opencode");
  await Promise.all([mkdir(primary, { recursive: true }), mkdir(named, { recursive: true })]);
  const select = options => selectSanitizedOpenCodeAuth({ provider: "openai", defaultDataDir: primary, env: {}, ...options });
  return { primary, named, select };
}

test("named account copies only its pinned provider's supported credential fields", async (t) => {
  const { primary, named, select } = await fixture(t);
  const oauth = { type: "oauth", access: "fixture-access", refresh: "fixture-refresh", expires: 91000, accountId: "fixture-account" };
  await writeFile(path.join(primary, "auth.json"), "not valid JSON");
  await writeFile(path.join(named, "auth.json"), JSON.stringify({ openai: { ...oauth, unused: "fixture-unrelated-field" }, deepseek: api("fixture-unrelated") }));
  const selected = await select({ profile: { dataHome: path.dirname(named) }, env: optIn });
  assert.deepEqual(selected, { OPENCODE_AUTH_CONTENT: JSON.stringify({ openai: oauth }) });
});

test("an opted-in provider key is the only credential for a default environment-only account", async (t) => {
  const { primary, select } = await fixture(t);
  await assert.rejects(select({}), { errorType: "sanitized_auth_missing" });
  assert.deepEqual(await select({ env: optIn }), { OPENAI_API_KEY: "fixture-environment" });
  await writeFile(path.join(primary, "auth.json"), JSON.stringify({ openai: api("fixture-file"), deepseek: api("fixture-unrelated") }));
  await assert.rejects(select({ env: optIn }), { errorType: "sanitized_auth_ambiguous" });
  assert.deepEqual(await select({ env: { ...optIn, CODEX_OPENCODE_ALLOW_SENSITIVE_ENV: "false" } }), {
    OPENCODE_AUTH_CONTENT: JSON.stringify({ openai: api("fixture-file") }),
  });
});

test("missing, ambiguous or unsafe named account files fail before fallback", async (t) => {
  const { primary, named, select } = await fixture(t);
  const target = path.join(primary, "auth.json");
  const auth = path.join(named, "auth.json");
  await writeFile(target, JSON.stringify({ openai: api("fixture-default") }));
  const fromNamed = () => select({ profile: { dataHome: path.dirname(named) }, env: optIn });
  await assert.rejects(fromNamed(), { errorType: "sanitized_auth_missing" });
  await writeFile(auth, '{"openai":{"type":"api","key":"first"},"openai":{"type":"api","key":"second"}}');
  await assert.rejects(fromNamed(), { errorType: "sanitized_auth_ambiguous" });
  await writeFile(auth, JSON.stringify({ openai: { type: "unsupported", secret: "fixture-unusable" } }));
  await assert.rejects(fromNamed(), error => error.errorType === "sanitized_auth_unusable" && !error.message.includes("fixture-unusable"));
  await writeFile(auth, Buffer.concat([Buffer.from('{"openai":{"type":"api","key":"'), Buffer.from([0xff]), Buffer.from('"}}')]));
  await assert.rejects(fromNamed(), { errorType: "sanitized_auth_unusable" });
  await rm(auth);
  try { await symlink(target, auth, "file"); }
  catch (error) { if (error.code === "EPERM") return; throw error; }
  await assert.rejects(fromNamed(), { errorType: "sanitized_auth_unusable" });
});

test("sanitized V1 child environment carries one selected profile and no ambient passthrough", async (t) => {
  const { primary, named } = await fixture(t);
  const root = path.dirname(path.dirname(primary));
  const other = path.join(root, "other", "opencode");
  const configDir = path.join(root, "config", "opencode");
  await Promise.all([mkdir(configDir, { recursive: true }), mkdir(other, { recursive: true })]);
  Object.assign(process.env, optIn, { CODEX_OPENCODE_CLI_MAJOR: "1", CODEX_OPENCODE_DEFAULT_PROFILE: "",
    CODEX_OPENCODE_STATE_DIR: path.join(root, "state"), XDG_DATA_HOME: path.dirname(primary), XDG_CONFIG_HOME: path.dirname(configDir),
    CODEX_OPENCODE_PROFILE_BASE: JSON.stringify({ configDir }),
    CODEX_OPENCODE_PROFILES: JSON.stringify({ named: { dataHome: path.dirname(named) }, other: { dataHome: path.dirname(other) } }),
    OPENCODE_AUTH_CONTENT: "fixture-ambient-auth",
  });
  await writeFile(path.join(primary, "auth.json"), "not valid JSON");
  await writeFile(path.join(named, "auth.json"), JSON.stringify({ openai: api("fixture-named"), deepseek: api("fixture-in-file") }));
  await writeFile(path.join(other, "auth.json"), JSON.stringify({ openai: api("fixture-other"), deepseek: api("fixture-in-file") }));
  const { __selfTest: { internals } } = await import("../server.js");
  function childEnvironment(env) {
    const result = spawnSync(process.execPath, ["-e", 'process.stdout.write(JSON.stringify(process.env))'], { env, encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  for (const id of ["named", "other"]) {
    await internals.withOpenCodeWorkerProfile({ runnerProfile: id, sanitizedWorkspace: {}, cwd: root }, async () => {
      const runtime = await internals.createIsolatedOpenCodeRuntime({ requireAuth: true });
      try {
        const metadataEnvironment = childEnvironment(runtime.env);
        assert.equal(metadataEnvironment.OPENCODE_AUTH_CONTENT, undefined);
        assert.equal(metadataEnvironment.OPENAI_API_KEY, undefined);
        const payloadEnvironment = childEnvironment({ ...runtime.env, ...runtime.authEnv });
        assert.deepEqual(JSON.parse(payloadEnvironment.OPENCODE_AUTH_CONTENT), { openai: api(`fixture-${id}`) });
        assert.equal(payloadEnvironment.OPENAI_API_KEY, undefined);
        assert.equal(payloadEnvironment.DEEPSEEK_API_KEY, undefined);
        assert.doesNotMatch(JSON.stringify(payloadEnvironment), /fixture-in-file|fixture-ambient-auth|fixture-environment|fixture-unrelated/);
        assert.deepEqual((await readdir(runtime.root)).sort(), ["cache", "config", "home", "state", "tmp"]);
      } finally {
        assert.equal((await internals.wipeIsolatedOpenCodeRuntime(runtime.root)).ok, true);
        await assert.rejects(readdir(runtime.root), { code: "ENOENT" });
      }
    });
  }
  await rm(path.join(primary, "auth.json"));
  const runtime = await internals.createIsolatedOpenCodeRuntime({ requireAuth: true });
  try {
    const child = childEnvironment({ ...runtime.env, ...runtime.authEnv });
    assert.equal(child.OPENAI_API_KEY, "fixture-environment");
    assert.equal(child.DEEPSEEK_API_KEY, undefined);
    assert.equal(child.OPENCODE_AUTH_CONTENT, undefined);
  } finally { assert.equal((await internals.wipeIsolatedOpenCodeRuntime(runtime.root)).ok, true); }
});

test("the unsupported sanitized V2 path refuses before reading any authorization file", async t => {
  const { primary } = await fixture(t);
  const root = path.dirname(path.dirname(primary));
  await writeFile(path.join(primary, "auth.json"), JSON.stringify({ openai: api("v2-fixture-never-read") }));
  const source = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import path from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    let reads = 0;
    for (const key of ["open", "lstat", "readFile"]) {
      const original = fs.promises[key];
      fs.promises[key] = (file, ...args) => {
        if (typeof file === "string" && path.basename(file) === "auth.json") reads++;
        return original(file, ...args);
      };
    }
    syncBuiltinESMExports();
    const { __selfTest: { internals } } = await import(${JSON.stringify(new URL("../server.js", import.meta.url).href)});
    await assert.rejects(internals.createIsolatedOpenCodeRuntime({ requireAuth: true }), { errorType: "sanitized_v2_unsupported" });
    assert.equal(reads, 0);
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", source], {
    env: { ...process.env, CODEX_OPENCODE_CLI_MAJOR: "2", CODEX_OPENCODE_STATE_DIR: path.join(root, "state"),
      XDG_DATA_HOME: path.dirname(primary), XDG_CONFIG_HOME: path.join(root, "config") },
    encoding: "utf8", windowsHide: true, timeout: 15_000,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.doesNotMatch(result.stdout + result.stderr, /v2-fixture-never-read/);
});
