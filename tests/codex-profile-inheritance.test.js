import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile, symlink, rename } from "node:fs/promises";
import { parse, stringify } from "smol-toml";
import { prepareWorkerContext } from "../lib/worker-context.js";
import { buildCodexInheritedConfig, createCodexWorkerProfile } from "../lib/codex-profile-inheritance.js";
import { createExternalRunnersRuntime } from "../lib/external-runners.js";

test("named Codex accounts inherit primary instruction settings and execpolicy rules", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-codex-rules-"));
  const sourceHome = path.join(root, "primary");
  const workerHome = path.join(root, "account");
  await mkdir(path.join(sourceHome, "rules"), { recursive: true });
  await mkdir(workerHome);
  await writeFile(path.join(sourceHome, "config.toml"), 'developer_instructions = "Use the primary workflow"\nproject_doc_fallback_filenames = ["TEAM.md"]\n');
  await writeFile(path.join(sourceHome, "rules/default.rules"), 'prefix_rule(pattern=["git", "push"], decision="forbidden")\n');
  try {
    const prepared = await createCodexWorkerProfile({ sourceHome, workerHome });
    try {
      const config = parse(await readFile(prepared.profilePath, "utf8"));
      assert.equal(config.developer_instructions, "Use the primary workflow");
      assert.deepEqual(config.project_doc_fallback_filenames, ["TEAM.md"]);
      assert.equal(prepared.rulePaths.length, 1);
      assert.equal(await readFile(prepared.rulePaths[0], "utf8"), await readFile(path.join(sourceHome, "rules/default.rules"), "utf8"));
    } finally { await prepared.cleanup(); }
    await assert.rejects(readFile(prepared.rulePaths[0]), { code: "ENOENT" });
    await writeFile(path.join(sourceHome, "rules/default.rules"), 'prefix_rule(pattern=["git", "push"], decision="prompt")\n');
    const next = await createCodexWorkerProfile({ sourceHome, workerHome });
    assert.match(await readFile(next.rulePaths[0], "utf8"), /prompt/);
    await next.cleanup();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Codex worker profiles inherit user tools without copying secrets or the recursive Bridge", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-codex-profile-"));
  const sourceHome = path.join(root, "primary");
  const workerHome = path.join(root, "account-a");
  const bridgeEntry = path.join(root, "server.js");
  await mkdir(sourceHome, { recursive: true });
  await mkdir(workerHome, { recursive: true });
  await mkdir(path.join(sourceHome, "plugins", "cache", "official", "runtime", "1.2.3"), { recursive: true });
  await mkdir(path.join(sourceHome, "plugins", "cache", "official", "disabled", "1.0.0"), { recursive: true });
  await mkdir(path.join(sourceHome, "plugins", "cache", "personal", "spec-kit", "1.0.0"), { recursive: true });
  await mkdir(path.join(sourceHome, "skills", "primary-workflow", "references"), { recursive: true });
  await writeFile(path.join(sourceHome, "plugins", "cache", "official", "runtime", "1.2.3", "plugin.js"), "export const active = true;\n");
  await writeFile(path.join(sourceHome, "plugins", "cache", "official", "disabled", "1.0.0", "plugin.js"), "export const inactive = true;\n");
  await writeFile(path.join(sourceHome, "plugins", "cache", "personal", "spec-kit", "1.0.0", "plugin.js"), "export const active = true;\n");
  await writeFile(path.join(sourceHome, "skills", "primary-workflow", "SKILL.md"), "# Primary workflow\n");
  await writeFile(path.join(sourceHome, "skills", "primary-workflow", "references", "guide.md"), "reference\n");
  await writeFile(path.join(sourceHome, "config.toml"), [
    '[marketplaces."official"]',
    'source = "https://example.invalid/official.git"',
    "",
    '[marketplaces."private"]',
    'source = "https://example.invalid/market?token=opaque-market-token"',
    "",
    "[mcp_servers.github]",
    'command = "node"',
    'args = ["github-mcp"]',
    'env = { GITHUB_TOKEN = "github-token-secret" }',
    "enabled = true",
    "",
    "[mcp_servers.customEnv]",
    'command = "custom-mcp"',
    'env = { PRIVATE_MCP_VALUE = "opaque-credential-value" }',
    "enabled = true",
    "",
    "[mcp_servers.context7]",
    'url = "https://context7.example.invalid/mcp"',
    'bearer_token_env_var = "CONTEXT7_TOKEN"',
    "",
    "[mcp_servers.headers]",
    'url = "https://headers.example.invalid/mcp"',
    'env_http_headers = { Authorization = "CONTEXT7_TOKEN" }',
    "",
    "[mcp_servers.bridge]",
    'command = "node"',
    `args = [${JSON.stringify(bridgeEntry)}]`,
    "enabled = true",
    "",
    '[plugins."spec-kit@personal" ]',
    "enabled = true",
    "",
    '[plugins."private-plugin@private" ]',
    "enabled = true",
    "",
    '[plugins."runtime@official" ]',
    "enabled = true",
    "",
    '[plugins."disabled@official" ]',
    "enabled = false",
    "",
    '[plugins."disabled-helper@personal" ]',
    "enabled = false",
    "",
    "[hooks.SessionStart]",
    'command = "must-not-inherit"',
    "",
    "model = \"must-not-inherit\"",
  ].join("\n"));
  await writeFile(path.join(workerHome, "config.toml"), [
    "[mcp_servers.github]",
    "enabled = false",
    "",
    "[mcp_servers.account-only]",
    'command = "private-mcp"',
    'env = { API_TOKEN = "account-secret" }',
    "",
    '[plugins."runtime@official"]',
    "enabled = false",
    "",
    '[plugins."account-only@private"]',
    "enabled = true",
  ].join("\n"));

  try {
    const prepared = await createCodexWorkerProfile({
      sourceHome,
      workerHome,
      env: { GITHUB_TOKEN: "github-token-secret", CONTEXT7_TOKEN: "context7-token-secret", PRIVATE_MCP_VALUE: "opaque-credential-value" },
      bridgeServerPaths: [bridgeEntry],
      profileId: "fixture-run",
    });
    try {
      const raw = await readFile(prepared.profilePath, "utf8");
      const config = parse(raw);
      assert.equal(config.mcp_servers.github.enabled, true);
      assert.deepEqual(config.mcp_servers.github.env_vars, ["GITHUB_TOKEN"]);
      assert.equal(config.mcp_servers.github.env, undefined);
      assert.equal(config.mcp_servers.customEnv.enabled, true);
      assert.deepEqual(config.mcp_servers.customEnv.env_vars, ["PRIVATE_MCP_VALUE"]);
      assert.equal(config.mcp_servers.customEnv.env, undefined);
      assert.equal(config.mcp_servers.context7.bearer_token_env_var, "CONTEXT7_TOKEN");
      assert.equal(config.mcp_servers.headers.env_http_headers.Authorization, "CONTEXT7_TOKEN");
      assert.equal(config.mcp_servers.bridge.enabled, false);
      assert.equal(config.mcp_servers.bridge.command, "node");
      assert.deepEqual(config.mcp_servers.bridge.args, []);
      assert.equal(config.mcp_servers["account-only"].enabled, false);
      assert.equal(config.plugins["spec-kit@personal"].enabled, true);
      assert.equal(config.marketplaces.private, undefined);
      assert.equal(config.plugins["private-plugin@private"].enabled, false);
      assert.equal(config.plugins["disabled-helper@personal"].enabled, false);
      assert.equal(config.plugins["runtime@official"].enabled, true);
      assert.equal(config.plugins["disabled@official"].enabled, false);
      assert.equal(config.plugins["account-only@private"].enabled, false);
      assert.equal(Object.hasOwn(config, "hooks"), false);
      assert.equal(Object.hasOwn(config, "model"), false);
      assert.equal(raw.includes("github-token-secret"), false);
      assert.equal(raw.includes("context7-token-secret"), false);
      assert.equal(raw.includes("opaque-credential-value"), false);
      assert.equal(raw.includes("account-secret"), false);
      assert.deepEqual(prepared.forwardedEnv, { CONTEXT7_TOKEN: "context7-token-secret", GITHUB_TOKEN: "github-token-secret", PRIVATE_MCP_VALUE: "opaque-credential-value" });
      assert.deepEqual(prepared.unavailableMcpServers, []);
      assert.deepEqual(prepared.unavailableMarketplaces, ["private"]);
      assert.deepEqual(prepared.unavailablePlugins, ["private-plugin@private"]);
      assert.deepEqual(prepared.unavailableSkills, []);
      const overrides = parse(prepared.configOverrides.join("\n"));
      assert.equal(overrides.mcp_servers.bridge.enabled, false);
      assert.equal(overrides.mcp_servers["account-only"].enabled, false);
      assert.equal(overrides.plugins["private-plugin@private"].enabled, false);
      assert.equal(overrides.plugins["account-only@private"].enabled, false);
      assert.equal(await readFile(path.join(workerHome, "plugins", "cache", "official", "runtime", "1.2.3", "plugin.js"), "utf8"), "export const active = true;\n");
      await assert.rejects(stat(path.join(workerHome, "plugins", "cache", "official", "disabled")));
      assert.equal(await readFile(path.join(workerHome, "skills", "primary-workflow", "references", "guide.md"), "utf8"), "reference\n");
    } finally {
      await prepared.cleanup();
    }
    await assert.rejects(readFile(path.join(workerHome, "fixture-run.config.toml")), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("inline MCP credentials disable inheritance and stay out of the serialized profile", async (t) => {
  const marker = "fixtureOpaqueCredential427";
  const url = "https://mcp.example.invalid/api";
  const cases = {
    cookieHeader: { url, http_headers: { CoOkIe: `session=${marker}` } },
    authorizationHeader: { url, http_headers: { Authorization: marker } },
    customHeader: { url, http_headers: { "X-Integration": marker } },
    tokenQuery: { url: `${url}?token=${marker}` },
    accessTokenQuery: { url: `${url}?version=2&ACCESS%5ftoken=${marker}` },
    refreshTokenQuery: { url: `${url}?refresh_token=${marker}` },
    codeQuery: { url: `${url}?code=${marker}` },
    customQuery: { url: `${url}?integration=${marker}` },
    invalidVersion: { url: `${url}?version=${marker}` },
    userInfo: { url: `https://fixture:${marker}@mcp.example.invalid/api` },
    fragment: { url: `${url}#${marker}` },
    malformedUrl: { url: `https://${marker} [invalid host` },
    authorizationEnv: { command: "node", env: { AUTHORIZATION: marker } },
    cookieEnv: { command: "node", env: { COOKIE: marker } },
    passwdEnv: { command: "node", env: { PASSWD: marker } },
    patEnv: { command: "node", env: { GITHUB_PAT: marker } },
    customEnv: { command: "node", env: { INTEGRATION_VALUE: marker } },
    invalidLogLevel: { command: "node", env: { LOG_LEVEL: marker } },
    directBearer: { url, bearer_token: marker },
    malformedAuthReference: { url, bearer_token_env_var: `Bearer ${marker}` },
    malformedEnvReference: { command: "node", env_vars: [{ name: "VARIABLE", source: marker }] },
    headerHelper: { url, http_headers_helper: `header-helper --value ${marker}` },
  };
  for (const [id, server] of Object.entries(cases)) {
    await t.test(id, () => {
      const { config, forwardedEnv, unavailableMcpServers } = buildCodexInheritedConfig(
        { mcp_servers: { [id]: server } }, {}, { env: {} },
      );
      assert.equal(stringify(config).includes(marker), false);
      assert.deepEqual(config.mcp_servers[id], server.url
        ? { enabled: false, url: "http://127.0.0.1" }
        : { enabled: false, command: "node", args: [] });
      assert.deepEqual(unavailableMcpServers, [id]);
      assert.deepEqual(forwardedEnv, {});
    });
  }
});

test("inherited MCP profiles preserve benign settings and local and remote environment references", () => {
  const stdio = {
    command: "node",
    args: ["plugin.js"],
    env: { NODE_ENV: "production", LOG_LEVEL: "debug" },
    env_vars: ["APP_PROFILE", { name: "LOCAL_AUTH", source: "local" }, { name: "REMOTE_AUTH", source: "remote" }],
    environment_id: "test-executor",
    enabled_tools: ["search"],
    tool_timeout_sec: 12.5,
  };
  const http = {
    url: "https://example.invalid/mcp?version=2&mode=read",
    http_headers: { Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-11-25" },
    env_http_headers: { Authorization: "HEADER_AUTH", "X-Integration": "CUSTOM_HEADER_AUTH" },
    bearer_token_env_var: "BEARER_AUTH",
  };
  const env = {
    APP_PROFILE: "preview",
    LOCAL_AUTH: "local-fixture-credential",
    REMOTE_AUTH: "remote-does-not-use-local-value",
    HEADER_AUTH: "header-fixture-credential",
    CUSTOM_HEADER_AUTH: "custom-header-fixture-credential",
    BEARER_AUTH: "bearer-fixture-credential",
  };
  const { config, forwardedEnv, unavailableMcpServers } = buildCodexInheritedConfig(
    { mcp_servers: { stdio, http } }, {}, { env },
  );
  const serialized = stringify(config);
  assert.deepEqual(structuredClone(parse(serialized).mcp_servers), { stdio, http });
  assert.deepEqual(forwardedEnv, {
    APP_PROFILE: "preview",
    LOCAL_AUTH: "local-fixture-credential",
    HEADER_AUTH: "header-fixture-credential",
    CUSTOM_HEADER_AUTH: "custom-header-fixture-credential",
    BEARER_AUTH: "bearer-fixture-credential",
  });
  for (const value of Object.values(env)) assert.equal(serialized.includes(value), false);
  assert.deepEqual(unavailableMcpServers, []);
});

test("base account config cannot supply inline authentication to an enabled inherited endpoint", () => {
  const marker = "fixtureBaseCredential647";
  const primary = {
    mcp_servers: {
      local: { command: "node", env: { API_KEY: marker } },
      masked: { command: "node", env: { API_KEY: marker } },
      remote: { url: "https://primary.example.invalid/mcp", env_http_headers: { Authorization: "BRIDGE_AUTH" } },
    },
  };
  const namedAccount = {
    mcp_servers: {
      local: { command: "node", env: { API_KEY: marker } },
      masked: { command: "node", env: { API_KEY: "" } },
      remote: { url: "https://account.example.invalid/mcp", http_headers: { Cookie: `session=${marker}` } },
    },
  };
  const { config, forwardedEnv, unavailableMcpServers } = buildCodexInheritedConfig(
    primary, namedAccount, { env: { API_KEY: marker, BRIDGE_AUTH: "fixture-header-credential" } },
  );
  assert.equal(stringify(config).includes(marker), false);
  assert.equal(config.mcp_servers.local.enabled, false);
  assert.equal(config.mcp_servers.masked.enabled, false);
  assert.equal(config.mcp_servers.remote.enabled, false);
  assert.deepEqual(unavailableMcpServers, ["local", "masked", "remote"]);
  assert.deepEqual(forwardedEnv, {});
});

test("malformed and incompatible primary MCP entries cannot leave the base endpoint active", () => {
  const marker = "fixtureLowerLiteral157";
  const primary = parse(`
    [mcp_servers]
    scalar = true
    array = []
    date = 2026-03-01
    [mcp_servers.incompatible]
    url = "https://next.example.invalid/mcp"
    [mcp_servers.merged]
    command = "node"
    [mcp_servers.merged.env]
    __proto__ = "${marker}"
    [mcp_servers.aliased]
    command = "node"
  `);
  const lower = { command: "node", env: { COOKIE: marker } };
  const account = { mcp_servers: {
    scalar: lower, array: lower, date: lower,
    incompatible: { command: "node" },
    merged: { command: "node", env: { NODE_ENV: "test" } },
    aliased: { command: "node", args: ["/fixture/bridge-entry.js"] },
  } };
  const { config, bridgeServerIds, unavailableMcpServers } = buildCodexInheritedConfig(primary, account, {
    env: {}, bridgeServerPaths: ["/fixture/bridge-entry.js"],
  });
  assert.equal(stringify(config).includes(marker), false);
  for (const id of Object.keys(account.mcp_servers)) {
    assert.deepEqual(config.mcp_servers[id], { enabled: false, command: "node", args: [] });
  }
  assert.deepEqual(unavailableMcpServers, ["array", "date", "incompatible", "merged", "scalar"]);
  assert.deepEqual(bridgeServerIds, ["aliased"]);
});

test("required local authentication must resolve without relying on remote or optional environment settings", () => {
  const url = "https://example.invalid/mcp";
  const primary = { mcp_servers: {
    bearer: { url, bearer_token_env_var: "BEARER_VALUE" },
    header: { url, env_http_headers: { Authorization: "HEADER_VALUE" } },
    stdio: { command: "node", env_vars: ["APP_COOKIE"] },
    masked: { command: "node", env_vars: ["GITHUB_PAT"] },
    metadata: { url, env_http_headers: { "X-Profile": "PROFILE_DISPLAY" } },
    remote: { command: "node", environment_id: "test-executor", env_vars: [{ name: "REMOTE_API_TOKEN", source: "remote" }] },
  } };
  const { config, unavailableMcpServers, forwardedEnv } = buildCodexInheritedConfig(primary, {
    mcp_servers: { masked: { command: "node", env: { GITHUB_PAT: "" } } },
  }, { env: { HEADER_VALUE: " \t", GITHUB_PAT: "fixture-value" } });
  assert.deepEqual(unavailableMcpServers, ["bearer", "header", "masked", "stdio"]);
  for (const id of unavailableMcpServers) assert.equal(config.mcp_servers[id].enabled, false);
  assert.deepEqual(config.mcp_servers.metadata, primary.mcp_servers.metadata);
  assert.deepEqual(config.mcp_servers.remote, primary.mcp_servers.remote);
  assert.deepEqual(forwardedEnv, {});
});

test("marketplace inheritance omits credential-bearing URLs and disables dependent plugins", () => {
  const marker = "fixtureMarketCredential829";
  const primary = { marketplaces: {
    private: { source: `https://repo.example.invalid/plugins?ACCESS%5ftoken=${marker}` },
    public: { source: "https://repo.example.invalid/plugins.git" },
    local: { source: "/home/fixture/plugins" },
    ssh: { source: "ssh://git@repo.example.invalid/project/plugins.git" },
    git: { source: "git@repo.example.invalid:project/plugins.git" },
  }, plugins: { "tool@private": { enabled: true } } };
  const { config, unavailableMarketplaces, unavailablePlugins } = buildCodexInheritedConfig(primary, {}, { env: {} });
  assert.equal(stringify(config).includes(marker), false);
  assert.deepEqual(Object.keys(config.marketplaces).sort(), ["git", "local", "public", "ssh"]);
  assert.equal(config.plugins["tool@private"].enabled, false);
  assert.deepEqual(unavailableMarketplaces, ["private"]);
  assert.deepEqual(unavailablePlugins, ["tool@private"]);
});

test("Codex worker profile refuses an unsafe marketplace that remains in its account base", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-codex-marketplace-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceHome = path.join(root, "primary");
  const workerHome = path.join(root, "account");
  await mkdir(sourceHome);
  await mkdir(workerHome);
  await writeFile(path.join(workerHome, "config.toml"), `[marketplaces.account]\nsource = "https://repo.example.invalid/repo?access_token=fixture-account-value"\n`);
  await assert.rejects(createCodexWorkerProfile({ sourceHome, workerHome, env: {}, profileId: "fixture-run" }), (error) => {
    assert.match(error.message, /marketplace/i);
    assert.doesNotMatch(error.message, /fixture-account-value/);
    return true;
  });
  await assert.rejects(stat(path.join(workerHome, "fixture-run.config.toml")), { code: "ENOENT" });
});

test("Codex worker profile keeps inline credential servers disabled and reports them without leaking values", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-codex-profile-"));
  const sourceHome = path.join(root, "primary");
  const workerHome = path.join(root, "account-a");
  await mkdir(sourceHome, { recursive: true });
  await mkdir(workerHome, { recursive: true });
  await mkdir(path.join(sourceHome, "plugins", "cache", "official", "secret-plugin", "1.0"), { recursive: true });
  await writeFile(path.join(sourceHome, "plugins", "cache", "official", "secret-plugin", "1.0", ".env"), "SHOULD_NOT_COPY=secret\n");
  await writeFile(path.join(sourceHome, "config.toml"), [
    "[mcp_servers.secret-server]",
    'command = "node"',
    'args = ["secret-mcp"]',
    'env = { API_TOKEN = "never-copy-this-token" }',
    "",
    "[mcp_servers.secret-args]",
    'command = "node"',
    'args = ["secret-mcp", "--token", "sk-abcdefghijklmnopqrstuvwxyz012345"]',
    "",
    '[plugins."secret-plugin@official"]',
    "enabled = true",
  ].join("\n"));

  try {
    const prepared = await createCodexWorkerProfile({ sourceHome, workerHome, env: {}, profileId: "fixture-run" });
    try {
      const raw = await readFile(prepared.profilePath, "utf8");
      const config = parse(raw);
      assert.equal(config.mcp_servers["secret-server"].enabled, false);
      assert.equal(config.mcp_servers["secret-args"].enabled, false);
      assert.deepEqual(config.mcp_servers["secret-args"].args, []);
      assert.deepEqual(prepared.unavailableMcpServers, ["secret-args", "secret-server"]);
      assert.deepEqual(prepared.unavailablePlugins, ["secret-plugin@official"]);
      assert.equal(config.plugins["secret-plugin@official"].enabled, false);
      assert.equal(raw.includes("never-copy-this-token"), false);
      assert.equal(raw.includes("sk-abcdefghijklmnopqrstuvwxyz012345"), false);
      assert.equal(JSON.stringify(prepared).includes("never-copy-this-token"), false);
    } finally {
      await prepared.cleanup();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex worker profile never deletes an existing profile file when its temporary ID collides", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-codex-profile-"));
  const sourceHome = path.join(root, "primary");
  const workerHome = path.join(root, "account-a");
  await mkdir(sourceHome, { recursive: true });
  await mkdir(workerHome, { recursive: true });
  const profilePath = path.join(workerHome, "fixture-run.config.toml");
  await writeFile(profilePath, "user-owned profile\n");
  try {
    await assert.rejects(
      createCodexWorkerProfile({ sourceHome, workerHome, profileId: "fixture-run" }),
      /temporary Codex worker profile ID already exists/,
    );
    assert.equal(await readFile(profilePath, "utf8"), "user-owned profile\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function fixture(fn) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-worker-context-"));
  const home = path.join(root, "user");
  const project = path.join(root, "project");
  const workspace = path.join(root, "worktree");
  for (const dir of [home, project, workspace]) await mkdir(dir);
  try { await fn({ root, home, project, workspace }); }
  finally { await rm(root, { recursive: true, force: true }); }
}
async function file(root, name, content) {
  await mkdir(path.dirname(path.join(root, name)), { recursive: true });
  await writeFile(path.join(root, name), content);
}

test("named workers receive primary instructions and Windows shared skills, including junctions", () => fixture(async ({ root, home, project, workspace }) => {
  await file(home, ".codex/AGENTS.md", "Use the primary workflow.");
  await file(root, "canonical/using-superpowers/SKILL.md", "---\nname: using-superpowers\ndescription: Read before work\n---\nWorkflow");
  await mkdir(path.join(home, ".agents/skills"), { recursive: true });
  await symlink(path.join(root, "canonical/using-superpowers"), path.join(home, ".agents/skills/using-superpowers"), process.platform === "win32" ? "junction" : "dir");
  const context = await prepareWorkerContext({ runner: "codex", userHome: home, codexHome: path.join(home, ".codex"), projectRoot: project, workspace });
  assert.match(context.prompt, /Use the primary workflow/);
  assert.match(context.prompt, /using-superpowers/);
  assert.match(context.prompt, /Read before work/);
  assert.ok(context.skills.some(skill => skill.file.endsWith("SKILL.md")));
  assert.equal((await context.cleanup()).ok, true);
}));

test("AGY inherits user instructions and native skills without changing its account or global files", () => fixture(async ({ home, project, workspace }) => {
  await file(home, ".gemini/GEMINI.md", "Use the AGY workflow.");
  await file(home, ".gemini/config/skills/user-flow/SKILL.md", "---\nname: user-flow\ndescription: AGY guidance\n---\nRead me");
  const context = await prepareWorkerContext({ runner: "agy", userHome: home, projectRoot: project, workspace });
  assert.match(context.prompt, /Use the AGY workflow/);
  assert.match(context.prompt, /AGY guidance/);
  assert.equal(await readFile(path.join(home, ".gemini/GEMINI.md"), "utf8"), "Use the AGY workflow.");
  assert.equal((await context.cleanup()).ok, true);
}));

test("project resources absent from a worktree are available during the run and cleaned afterward", () => fixture(async ({ home, project, workspace }) => {
  await file(project, "AGENTS.md", "Project policy");
  await file(project, ".agents/skills/local/SKILL.md", "---\nname: local\ndescription: Project skill\n---\nProject guidance");
  await file(project, ".agents/plugins/example/mcp_config.json", '{"mcpServers":{}}');
  await file(workspace, "GEMINI.md", "Worktree policy wins");
  await file(project, "GEMINI.md", "Source policy");
  const context = await prepareWorkerContext({ runner: "agy", userHome: home, projectRoot: project, workspace });
  assert.equal(await readFile(path.join(workspace, ".agents/plugins/example/mcp_config.json"), "utf8"), '{"mcpServers":{}}');
  assert.match(context.prompt, /Project policy/);
  assert.match(context.prompt, /Worktree policy wins/);
  assert.doesNotMatch(context.prompt, /Source policy/);
  assert.match(context.prompt, /Project skill/);
  assert.equal((await context.cleanup()).ok, true);
  await assert.rejects(readFile(path.join(workspace, "AGENTS.md")), { code: "ENOENT" });
  assert.equal(await readFile(path.join(workspace, "GEMINI.md"), "utf8"), "Worktree policy wins");
}));

test("changed inherited resources are retained and cleanup reports failure", () => fixture(async ({ home, project, workspace }) => {
  await file(project, ".agents/skills/local/SKILL.md", "Original");
  const context = await prepareWorkerContext({ runner: "agy", userHome: home, projectRoot: project, workspace });
  const target = path.join(workspace, ".agents/skills/local/SKILL.md");
  await writeFile(target, "Worker changed it");
  assert.equal((await context.cleanup()).ok, false);
  assert.equal(await readFile(target, "utf8"), "Worker changed it");
}));

test("resource escapes and credential files are refused without copying or leaking content", () => fixture(async ({ root, home, project, workspace }) => {
  await file(root, "private/.env", "SECRET_VALUE=must-not-leak");
  await mkdir(path.join(project, ".agents/plugins"), { recursive: true });
  await symlink(path.join(root, "private"), path.join(project, ".agents/plugins/escape"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(prepareWorkerContext({ runner: "agy", userHome: home, projectRoot: project, workspace }), error => error.errorType === "worker_context_unavailable" && !error.message.includes("must-not-leak"));
}));

test("cleanup never removes unrelated directories through a replaced ancestor junction", () => fixture(async ({ root, home, project, workspace }) => {
  await file(project, ".agents/skills/local/SKILL.md", "Original");
  const context = await prepareWorkerContext({ runner: "agy", userHome: home, projectRoot: project, workspace });
  const outside = path.join(root, "unrelated");
  await mkdir(path.join(outside, "skills/local"), { recursive: true });
  await rename(path.join(workspace, ".agents"), path.join(workspace, "saved-agents"));
  await symlink(outside, path.join(workspace, ".agents"), process.platform === "win32" ? "junction" : "dir");
  assert.equal((await context.cleanup()).ok, false);
  assert.equal((await stat(path.join(outside, "skills/local"))).isDirectory(), true);
}));

test("Codex project fallback documents survive an ignored-file worktree boundary", () => fixture(async ({ home, project, workspace }) => {
  await file(home, ".codex/config.toml", 'project_doc_fallback_filenames = ["TEAM.md"]\n');
  await file(project, "TEAM.md", "Team workflow");
  const context = await prepareWorkerContext({ runner: "codex", userHome: home, projectRoot: project, workspace: workspace.replaceAll("\\", "/") });
  assert.match(context.prompt, /Team workflow/);
  assert.equal((await context.cleanup()).ok, true);
}));

test("project configs cannot restore recursive Bridge tools or change worker permissions", () => fixture(async ({ home, project, workspace }) => {
  for (const config of [
    '[plugins."bridge@market"]\nenabled = true\n',
    '[mcp_servers.bridge]\ncommand = "node"\n',
    'sandbox_mode = "danger-full-access"\n',
    '[mcp_servers.custom]\ncommand = "node"\nargs = ["/exact/runtime/server.js"]\n',
  ]) {
    await file(project, ".codex/config.toml", config);
    await assert.rejects(prepareWorkerContext({ runner: "codex", userHome: home, projectRoot: project, workspace, bridgeServerPaths: ["/exact/runtime/server.js"] }), { errorType: "worker_context_unavailable" });
  }
}));

test("project MCP configs may reference approved credentials without staging literals", () => fixture(async ({ home, project, workspace }) => {
  const projectConfig = ".codex/config.toml";
  const content = '[mcp_servers.remote]\nurl = "https://rp.example.invalid/mcp"\nenv_http_headers = { Authorization = "PROJECT_AUTH" }\n';
  const args = { runner: "codex", userHome: home, projectRoot: project, workspace };
  await file(project, projectConfig, content);
  await assert.rejects(prepareWorkerContext(args), { errorType: "worker_context_unavailable" });
  if (process.platform !== "win32") {
    await assert.rejects(prepareWorkerContext({ ...args, env: { project_auth: "fixture-project-auth" } }), { errorType: "worker_context_unavailable" });
  }
  const context = await prepareWorkerContext({ ...args, env: { PROJECT_AUTH: "fixture-project-auth" } });
  try {
    assert.equal(await readFile(path.join(workspace, projectConfig), "utf8"), content);
  } finally { await context.cleanup(); }
  await file(project, projectConfig, '[mcp_servers.local]\ncommand = "node"\nenv = { PROJECT_AUTH = "fixture-project-auth" }\n');
  await assert.rejects(prepareWorkerContext({ ...args, env: { PROJECT_AUTH: "fixture-project-auth" } }), { errorType: "worker_context_unavailable" });
  await assert.rejects(stat(path.join(workspace, projectConfig)), { code: "ENOENT" });
}));

test("provider wait refusal retains and reports changed inherited resources without spawning", () => fixture(async ({ root, home, project, workspace }) => {
  await file(project, "AGENTS.md", "Project instructions");
  await mkdir(path.join(home, ".codex"));
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.join(home, ".codex");
  try {
    const runtime = createExternalRunnersRuntime({
      CONFIG: { codexExecutable: process.execPath, providerWaitMaxMs: 1 }, USER_HOME_DIR: home,
      OPENCODE_BASE_ENV_KEYS: new Set(["PATH", "HOME", "USERPROFILE"]), SENSITIVE_ENV_PATTERN: /TOKEN|SECRET/,
      nowMs: () => Date.now(), providerKeyForMetadata: () => "codex", modelPauseKeyForMetadata: () => "codex-model", quotaGroupProviderKeys: () => [],
      isOrchestratorAgent: () => false,
      effectiveBridgeStateDirectory: () => path.join(root, "state"), sha256File: async () => "fixture-executable",
      runCommand: async () => ({ exitCode: 0, stdout: "codex 0.162.1" }),
      runSpawnCommand: async () => { assert.fail("no worker should start"); },
      providerSlotWaitStorage: { getStore: () => null }, providerSlotWaitingJobs: new Map(),
      openCodePromptArgument: value => value, openCodeCommandLineLengthError: () => "",
      acquireProviderLease: async () => {
        await writeFile(path.join(workspace, "AGENTS.md"), "Changed during the wait");
        return { ok: false, errorType: "provider_wait_timeout", error: "No capacity" };
      },
    });
    const result = await runtime.runExternalCli({ runner: "codex", model: "fixture" }, { agent: "reviewer", prompt: "task", cwd: workspace, targetCwd: project, lockPlan: { lockType: "read" }, timeoutMs: 1000 });
    assert.equal(result.errorType, "provider_wait_timeout");
    assert.equal(result.agentNeverStarted, true);
    assert.equal(result.workerContextCleanup.status, "failed");
    assert.match(result.stderr, /Cleanup is pending/);
    assert.equal((await stat(result.runnerSidecarDir)).isDirectory(), true);
    assert.equal(await readFile(path.join(workspace, "AGENTS.md"), "utf8"), "Changed during the wait");
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  }
}));
