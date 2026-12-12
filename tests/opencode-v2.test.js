import test from "node:test";
import assert from "node:assert/strict";
import { lstat, mkdtemp, mkdir, open, readFile, utimes, writeFile, rm } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import { tmpdir } from "node:os";
import path from "node:path";
import { v2AgentMetadata, v2BridgeCommand, v2BridgeOutput, v2ModelEvents, v2OperatorRouteConfig, v2ScopedWorkerConfig, verifyV2ScopedConfig, verifyV2ScopedReader } from "../lib/opencode-v2.js";
import { attestProviderRoute, RESPONSES_ROUTE_ADAPTER, ROUTE_PROVIDER_ID } from "../lib/provider-route.js";
import * as v2 from "../lib/opencode-v2.js";
import { DatabaseSync } from "node:sqlite";
import { createOpenCodeCommandRuntime } from "../lib/opencode-command.js";
import { createAgentPolicyRuntime } from "../lib/agent-policy.js";
import { createPluginPolicyRuntime } from "../lib/plugin-policy.js";
import { preflight, parseArguments } from "../bin/setup.js";

test("V2 inventory binds the requested checkout using the native location query schema", () => {
  assert.equal(typeof v2.v2InventoryOperationUrl, "function");
  const spec = { paths: { "/api/agent": { get: { operationId: "agent.list", parameters: [{ name: "location", in: "query", style: "deepObject" }] } } } };
  const url = new URL(v2.v2InventoryOperationUrl(spec, "agent.list", "C:/fixture/repo"), "http://127.0.0.1");
  assert.equal(url.searchParams.get("location[directory]"), "C:/fixture/repo");
  assert.equal(url.searchParams.has("directory"), false);
});

test("V2 commands use private servers and select the exact effective agent id", () => {
  const command = v2BridgeCommand(["debug", "agent", "reviewer"]);
  assert.deepEqual(command.args, ["debug", "agents", "--standalone"]);
  const metadata = JSON.parse(v2BridgeOutput(command, JSON.stringify([{id:"reviewer",name:"display",mode:"all",permissions:[{action:"*",resource:"*",effect:"deny"}],model:{providerID:"openai",id:"gpt-6.1-sol",variant:"high"},request:{body:{temperature:0}},system:"source"}])));
  assert.equal(metadata.name, "reviewer");
  assert.equal(metadata.model.modelID, "gpt-6.1-sol");
  assert.equal(metadata.temperature, 0);
  assert.throws(() => v2BridgeOutput(command, "[]"), /missing or duplicated/);
  assert.throws(() => v2AgentMetadata({id:"reviewer"}), /permissions/);
});

test("V2 wildcard defaults and later overrides preserve permission authority", () => {
  const agent = {id:"reviewer",permissions:[{action:"*",resource:"*",effect:"allow"},{action:"*",resource:"*",effect:"deny"},{action:"shell",resource:"git diff",effect:"allow"}]};
  const metadata = v2AgentMetadata(agent);
  assert.equal(metadata.tools.edit, false);
  assert.deepEqual(metadata.permission.filter(rule => rule.permission === "bash").map(({pattern,action}) => [pattern,action]), [["*","allow"],["*","deny"],["git diff","allow"]]);
  assert.equal(v2AgentMetadata({...agent,permissions:[...agent.permissions,{action:"edit",resource:"plan/*",effect:"allow"}]}).tools.edit, true);
  const denied = {action:"*",resource:"*",effect:"deny"};
  assert.throws(() => v2AgentMetadata({id:"x",permissions:[denied,{action:"ed*",resource:"*",effect:"allow"}]}), /action pattern/);
  assert.throws(() => v2AgentMetadata({id:"x",permissions:[denied,{action:"edit",resource:"*",effect:"unknown"}]}), /Invalid/);
  assert.throws(() => v2AgentMetadata({id:"x",permissions:[{action:"*",resource:"*",effect:"allow"}]}), /unknown tools/);
  assert.throws(() => v2AgentMetadata({id:"x",permissions:[denied,{action:"worktree_create",resource:"*",effect:"allow"}]}), /Unattested/);
  assert.throws(() => v2AgentMetadata({id:"x",permissions:[denied,{action:"*",resource:"**",effect:"allow"},
    ...["edit","shell","subagent","webfetch","websearch","external_directory","skill"].map(action=>({action,resource:"*",effect:"deny"}))]}), /wildcard grants/);
});

const requiredToolPolicy = createAgentPolicyRuntime({ USER_HOME_DIR: tmpdir(), SAFE_AGENT_BASH_ALLOW_PATTERNS: new Set(),
  CONTRACTOR_ALLOWED_SUBAGENTS: new Set(), WRITE_CAPABLE_AGENTS: new Set(), activeModelOverrideAllowlist: () => [] });
const denyAll = { action: "*", resource: "*", effect: "deny" };
const allowRead = { action: "read", resource: "*", effect: "allow" };
const readPlugin = { id: "opencode.tool.read", source: { type: "builtin" }, features: { server: true }, state: { status: "active" } };

// Exercise the real discovery chain without loading the MCP server or touching an operator profile.
const bridgeSource = await readFile(new URL("../bridge-runtime.js", import.meta.url), "utf8");
function section(start, end) {
  const first = bridgeSource.indexOf(start);
  const last = bridgeSource.indexOf(end, first);
  assert.ok(first >= 0 && last > first, start);
  return bridgeSource.slice(first, last);
}

test("V2 fingerprints all executable bytes even with the same size and restored mtime", async t => {
  const fingerprint = runInNewContext(section("async function v2ExecutableFingerprint(", "async function attestationFingerprint(")
    + "\nv2ExecutableFingerprint", { lstat, open, createHash, Buffer, process });
  const root = await mkdtemp(path.join(tmpdir(), "v2-executable-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "fixture");
  const bytes = Buffer.alloc(300001, 1);
  const time = new Date("2025-01-01T00:00:00Z");
  await writeFile(file, bytes);
  await utimes(file, time, time);
  const first = await fingerprint(file);
  assert.ok(first, "a stable regular file must have a fingerprint");
  assert.equal(first.at(-1), createHash("sha256").update(bytes).digest("hex"));
  bytes[bytes.length - 1]++;
  await writeFile(file, bytes);
  await utimes(file, time, time);
  const second = await fingerprint(file);
  assert.ok(second, "a stable rewrite must have a new fingerprint");
  assert.deepEqual(first.slice(0, -1), second.slice(0, -1));
  assert.notEqual(first.at(-1), second.at(-1));
  assert.equal(await fingerprint(root), null);
});

function discoveryFixture() {
  const agent = { id: "reviewer", mode: "primary", system: "private-prompt", model: { providerID: "test", id: "fixture" },
    permissions: [denyAll, allowRead, { action: "skill", resource: "*", effect: "allow" }] };
  const state = {
    calls: 0, policies: 0, ttl: 60000, input: "a", env: { XDG_DATA_HOME: "account-a" }, profile: null,
    policy: { ok: true, mode: "pure", plugins: [] },
    inventory: { agents: [agent], skills: [{ id: "one", path: "/managed/one/SKILL.md" }],
      builtinTools: v2.v2BuiltinToolInventory({ data: [readPlugin] }) },
  };
  const runtime = runInNewContext([
    section("async function runSingleFlight(", "// Attestation results"),
    section("const attestationCacheStatus =", "function attestationCacheTtlMs("),
    section("function parseAgentList(", "async function debugAgentExists("),
    section("const managedSkillDebugFlights =", "// Speed-up option 3"),
    section("async function readAgentDebugMetadata(", "function activeModelOverrideAllowlist("),
    section("const v2InventoryFlights =", "async function createAttestedOpenCodeRuntime("),
    "({ withAttestationFingerprintScope, finishAttestationFingerprintScope, listAvailableAgents, readAgentDebugMetadata, readAgentDebugMetadataUncached, safeOpenCodeCommand })",
  ].join("\n"), {
    path, process, AsyncLocalStorage, createHash, v2BridgeCommand, v2BridgeOutput,
    CONFIG: { openCodeCliMajor: "2", attestationCommandTimeoutMs: 1000 },
    sharedAttestationCache: { withAttestationFingerprintScope: fn => fn(), finishAttestationFingerprintScope() {} },
    cachedAttestation: (_key, fn) => fn(), attestationCacheTtlMs: () => state.ttl,
    attestationFingerprint: async () => state.input, attestationCwdKey: String, agentMetadataCacheKey: String,
    OPENCODE_EXE: "fixture", BRIDGE_RUNTIME_DIR: ".", RELEASE_REQUIRED_MANAGED_AGENTS: ["reviewer"],
    openCodeProfileRuntime: { current: () => state.profile }, buildOpenCodeEnv: () => state.env,
    normalizePathForCompare: String, summarizeStderr: String,
    normalizeAgentDebugMetadata: requiredToolPolicy.normalizeAgentDebugMetadata,
    verifyExternalPluginPolicy: async () => { state.policies++; return state.policy; },
    managedAgentSourceProfileError: async () => { state.afterAgent?.(); return null; },
    managedSkillPolicyError: async (_agent, { debugSkills, metadata }) =>
      metadata.skillDenied || debugSkills?.[0]?.location === "/managed/one/SKILL.md"
        ? null : { errorType: "managed_skill_integrity_failed" },
    runSpawnCommand: async () => {
      state.calls++;
      await new Promise(resolve => setImmediate(resolve));
      return state.failure || { exitCode: 0, stdout: JSON.stringify(state.inventory), stderr: "" };
    },
  });
  const read = (options = {}, cwd = "/fixture") => runtime.readAgentDebugMetadata("reviewer", cwd, options);
  return { state, read, ...runtime };
}

test("V2 shares one cold inventory within discovery and projects each admission separately", async () => {
  const f = discoveryFixture();
  await f.withAttestationFingerprintScope(async () => {
    const list = await f.listAvailableAgents("/fixture");
    assert.equal(list.agents.get("reviewer"), "primary");
    const role = await f.read();
    assert.equal(role.ok, true);
    assert.equal(role.metadata.skillDenied, false);
    assert.equal(f.state.calls, 1);
    assert.equal(f.state.policies, 4);
    assert.doesNotMatch(JSON.stringify([list, role]), /private-prompt|XDG_DATA_HOME/);
    f.finishAttestationFingerprintScope();
    assert.ok((await f.read()).ok);
    assert.equal(f.state.calls, 2);
  });
  assert.ok((await f.readAgentDebugMetadataUncached("reviewer", "/fixture")).ok);
  assert.equal(f.state.calls, 3);
});

test("V2 metadata shares in-flight reads but never retains a completed inventory across calls", async () => {
  const f = discoveryFixture();
  assert.ok((await Promise.all([f.read(), f.read()])).every(r => r.ok));
  assert.equal(f.state.calls, 1);
  assert.ok((await f.read()).ok);
  assert.equal(f.state.calls, 2);
  for (const forcePure of [true, false]) {
    assert.ok((await f.read({ forcePure, runtimeContext: { root: "/private", env: f.state.env } })).ok);
  }
  assert.equal(f.state.calls, 6);
  f.state.input = null;
  assert.ok((await f.read()).ok);
  assert.equal(f.state.calls, 8);
});

test("V2 never hands a list to another cwd, expired scope or explicitly uncached read", async () => {
  for (const boundary of ["cwd", "finished", "expired", "fresh"]) {
    const f = discoveryFixture();
    await f.withAttestationFingerprintScope(async () => {
      await f.listAvailableAgents("/fixture");
      if (boundary === "finished") f.finishAttestationFingerprintScope();
      if (boundary === "expired") f.state.ttl = 0;
      const result = boundary === "fresh" ? await f.readAgentDebugMetadataUncached("reviewer", "/fixture")
        : await f.read({}, boundary === "cwd" ? "/elsewhere" : "/fixture");
      if (boundary === "cwd") {
        assert.equal(result.ok, false);
        assert.match(result.error, /inputs changed/);
      } else {
        assert.equal(result.ok, true);
        assert.equal(f.state.calls, 2, boundary);
      }
    });
  }
});

test("V2 concurrent commands join one helper only for the same non-private inputs", async () => {
  const f = discoveryFixture();
  const commands = [["agent", "list"], ["debug", "agent", "reviewer"], ["debug", "skill"]];
  const call = (args, options) => f.safeOpenCodeCommand(args, "/fixture", 1000, options);
  const results = await Promise.all(commands.map(args => call(args)));
  assert.ok(results.every(result => result.exitCode === 0));
  assert.equal(f.state.calls, 1);
  await Promise.all([call(commands[0]), call(commands[1], { runtimeContext: { env: f.state.env } })]);
  assert.equal(f.state.calls, 3);
});

test("V2 refuses stale skill evidence and repeats plugin admission before projecting it", async () => {
  for (const change of [
    s => { s.input = "b"; }, s => { s.input = null; }, s => { s.env.XDG_DATA_HOME = "account-b"; },
    s => { s.profile = { id: "other" }; }, s => { s.policy = { ok: true, mode: "allowlisted" }; },
    s => { s.policy = { ok: false, error: "blocked" }; },
  ]) {
    const f = discoveryFixture();
    f.state.afterAgent = () => change(f.state);
    const result = await f.read();
    assert.equal(result.errorType, "managed_skill_integrity_failed", String(change));
    assert.equal(f.state.calls, 1);
    assert.equal(f.state.policies, 3);
  }
});

test("V2 rejects invalid projections and retries with a new helper after failure", async () => {
  const f = discoveryFixture();
  for (const failure of [{ exitCode: 1, stderr: "failed" }, { exitCode: 0, stdout: "{" }]) {
    f.state.failure = failure;
    assert.equal((await f.read()).ok, false);
  }
  f.state.failure = null;
  const { agents, skills } = f.state.inventory;
  agents.push(agents[0]);
  assert.equal((await f.read()).ok, false);
  agents.pop();
  skills[0].path = "/wrong/one/SKILL.md";
  assert.equal((await f.read()).errorType, "managed_skill_integrity_failed");
  agents[0].permissions.push({ action: "skill", resource: "*", effect: "deny" });
  assert.ok((await f.read()).ok);
  assert.equal(f.state.calls, 5);
});

function v2RequiredToolCheck({ mode = "primary", entries = [readPlugin], permissions = [denyAll, allowRead], requiredTools = ["read"], pure = true } = {}) {
  const command = v2BridgeCommand(["debug", "agent", "reviewer"]);
  const agent = { id: "reviewer", mode, permissions, model: { providerID: "openai", id: "fixture" } };
  const builtinTools = v2.v2BuiltinToolInventory(entries === null ? null : { data: entries });
  const raw = JSON.parse(v2BridgeOutput(command, JSON.stringify({ agents: [agent], builtinTools }), { builtinToolsApproved: pure }));
  const metadata = requiredToolPolicy.normalizeAgentDebugMetadata(raw, "reviewer", { v2Inventory: true });
  return requiredToolPolicy.effectiveReadOnlyMetadataError({ ok: true, metadata }, { lockType: "read", scopeContract: { requiredTools } });
}

test("the V2 adapter admits a registered read tool for primary and all modes", () => {
  for (const mode of ["primary", "all"]) assert.equal(v2RequiredToolCheck({ mode }), null);
});

test("the V2 adapter distinguishes registration, permissions and missing evidence", () => {
  for (const [options, expectedReason] of [
    [{ entries: [] }, /no active built-in/],
    [{ entries: [{ ...readPlugin, source: { type: "npm" } }] }, /no active built-in/],
    [{ entries: [{ ...readPlugin, state: { status: "failed" } }] }, /no active built-in/],
    [{ permissions: [denyAll, allowRead, { action: "read", resource: "*", effect: "deny" }] }, /effective permissions/],
    [{ permissions: [allowRead, denyAll] }, /effective permissions/],
    [{ permissions: [denyAll, allowRead, { action: "read", resource: "secrets/*", effect: "deny" }] }, /effective permissions/],
    [{ entries: null }, /inventory evidence/],
    [{ pure: false }, /inventory evidence/],
    [{ entries: [readPlugin, readPlugin] }, /inventory evidence/],
    [{ requiredTools: ["github_search"] }, /inventory evidence/],
  ]) {
    const error = v2RequiredToolCheck(options);
    assert.equal(error?.errorType, "required_tools_unavailable");
    assert.match(error.error, expectedReason);
  }
});

test("V2 run flags pin the model variant on a private server and leave the prompt to stdin", () => {
  const { openCodeRunArgs, commandShape } = createOpenCodeCommandRuntime({CONFIG:{openCodeCliMajor:"2",allowExternalPlugins:false}, OPENCODE_EXE:"opencode"});
  const args = openCodeRunArgs("reviewer",{provider:"openai",model:"gpt-6.1-sol",variant:"high"});
  assert.ok(args.includes("--standalone"));
  assert.ok(args.includes("--model=openai/gpt-6.1-sol#high"));
  assert.ok(!args.includes("--pure"));
  assert.ok(!args.some(arg => arg.startsWith("--variant")));
  assert.equal(args.at(-1), "--model=openai/gpt-6.1-sol#high");
  assert.match(commandShape("reviewer"), /prompt via stdin/);
});

test("V2 skill inventory retains authoritative origins", () => {
  assert.deepEqual(JSON.parse(v2BridgeOutput(v2BridgeCommand(["debug","skill"]), JSON.stringify({data:[{id:"builder-safety",path:"/managed/skills/builder-safety/SKILL.md"}]}))), [{name:"builder-safety",location:"/managed/skills/builder-safety/SKILL.md"}]);
  assert.throws(() => v2BridgeOutput(v2BridgeCommand(["debug","skill"]), "[]"), /inventory/);
});

test("V2 pure policy refuses external plugins and active MCP in either config format", async () => {
  const root = await mkdtemp(path.join(tmpdir(),"bridge-v2-policy-"));
  const config = path.join(root,"config");
  await mkdir(config);
  const {verifyExternalPluginPolicyUnshared: verify} = createPluginPolicyRuntime({CONFIG:{openCodeCliMajor:"2",allowExternalPlugins:false},DEFAULT_OPENCODE_CONFIG_DIR:config,buildOpenCodeEnv:()=>({HOME:root}),runCommand:async()=>({exitCode:0,stdout:"opencode v2.2.2"})});
  try {
    for (const bad of [{plugin:["bad@1.0.0"]},{plugins:[{package:"bad"}]},{mcp:{bad:{type:"local",command:["bad"]}}}]) {
      await writeFile(path.join(config,"opencode.json"),JSON.stringify(bad));
      assert.equal((await verify()).ok, false);
    }
    await writeFile(path.join(config,"opencode.json"),JSON.stringify({plugins:[],mcp:{off:{disabled:true}}}));
    assert.equal((await verify()).ok, true);
    const oldPolicy=createPluginPolicyRuntime({CONFIG:{openCodeCliMajor:"1",allowExternalPlugins:false},DEFAULT_OPENCODE_CONFIG_DIR:config,buildOpenCodeEnv:()=>({HOME:root})});
    assert.equal((await oldPolicy.verifyExternalPluginPolicyUnshared()).ok,false,"native V2 disabled flags must not disable V1's enabled MCP servers");
    await mkdir(path.join(config,"plugin"));
    await writeFile(path.join(config,"plugin/untrusted.js"),"throw new Error('must never execute')");
    assert.equal((await verify()).ok,false);
  } finally { await rm(root,{recursive:true,force:true}); }
});

test("installer qualifies exact V2 pure, gates V2 Gemini package roots and refuses old pins", async () => {
  const options = parseArguments(["--client","codex","--skills"]);
  const commands = {git:{command:"git",args:[]},opencode:{command:"opencode",args:[]},codex:{command:"codex",args:[]},claude:null};
  const probe = (version,profile="pure") => preflight({...options,profile},{env:process.env,commands,log:()=>{},run:command=>({status:command?0:1,stdout:version})});
  assert.equal(probe("opencode v2.2.2").ok,true);
  assert.equal(probe("2.2.2").commands.openCodeMajor,"2");
  assert.equal(probe("2.2.1").ok,false);
  assert.equal(probe("2.2.2","gemini").ok,false);
  const prefix = await mkdtemp(path.join(tmpdir(), "bridge-v2-installer-plugin-"));
  try {
    const packageRoot = path.join(prefix, "node_modules", "@cortexkit", "opencode-antigravity-auth");
    await mkdir(packageRoot, { recursive: true });
    await writeFile(path.join(prefix, "package-lock.json"), "{}");
    await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({ name:"@cortexkit/opencode-antigravity-auth",version:"3.0.19" }));
    const geminiOptions = parseArguments(["--client","codex","--profile","gemini","--v2-plugin-package-root",prefix]);
    const geminiProbe = preflight(geminiOptions,{env:process.env,commands,log:()=>{},run:command=>({status:command?0:1,stdout:"opencode v2.2.2"})});
    assert.equal(geminiProbe.ok,true);
    assert.equal(geminiProbe.needsAuth,true);
    const oldPackage = parseArguments(["--profile","gemini","--v2-plugin-package-root",prefix]);
    await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({ name:"@cortexkit/opencode-antigravity-auth",version:"3.0.18" }));
    assert.equal(preflight(oldPackage,{env:process.env,commands,log:()=>{},run:command=>({status:command?0:1,stdout:"opencode v2.2.2"})}).ok,false);
  } finally { await rm(prefix,{recursive:true,force:true}); }
  assert.throws(()=>parseArguments(["--opencode-executable","relative"]), /absolute native/);
});

test("V2 observed model comes from this fresh native session, never the requested label or another session", async () => {
  const root = await mkdtemp(path.join(tmpdir(),"bridge-v2-model-"));
  await mkdir(path.join(root,"opencode"));
  const file = path.join(root,"opencode/opencode.db");
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE session_message (session_id TEXT, type TEXT, time_created INTEGER, seq INTEGER, data TEXT)");
    const insert = db.prepare("INSERT INTO session_message VALUES (?, 'assistant', ?, ?, ?)");
    insert.run("ses_fresh",10,1,JSON.stringify({model:{providerID:"actual",id:"older"}}));
    insert.run("ses_other",100,1,JSON.stringify({model:{providerID:"other",id:"wrong"}}));
    insert.run("ses_fresh",100,2,JSON.stringify({model:{providerID:"observed",id:"real"}}));
    const events=v2ModelEvents(JSON.stringify({type:"text",sessionID:"ses_fresh"}),{XDG_DATA_HOME:root},50);
    assert.equal(JSON.parse(events).properties.info.modelID,"real");
    assert.equal(JSON.parse(events).properties.info.providerID,"observed");
    assert.equal(v2ModelEvents("{}",{XDG_DATA_HOME:root},50),"");
    const mixed = [{ type: "text", sessionID: "ses_fresh" }, { type: "tool_use", sessionID: "ses_other" }];
    assert.equal(v2ModelEvents(mixed.map(item => JSON.stringify(item)).join("\n"), { XDG_DATA_HOME: root }, 50, { isolated: true }), "");
    assert.equal(v2ModelEvents(JSON.stringify({type:"text",sessionID:"ses_fresh"}),{XDG_DATA_HOME:root,OPENCODE_DB:":memory:"},50),"");
  } finally { db.close(); await rm(root,{recursive:true,force:true}); }
});

test("V2 runtime refuses an upgraded binary before attestation or inference", async () => {
  const runtime=createPluginPolicyRuntime({CONFIG:{openCodeCliMajor:"2",allowExternalPlugins:false},buildOpenCodeEnv:()=>({}),runCommand:async()=>({exitCode:0,stdout:"opencode v2.2.1"})});
  const result=await runtime.verifyExternalPluginPolicyUnshared();
  assert.equal(result.ok,false);
  assert.equal(result.errorType,"opencode_version_unsupported");
});

test("scoped V2 routes translate the pinned adapter and retain the existing HTTPS check", () => {
  const route = { provider: "fixture", model: "model", adapter: RESPONSES_ROUTE_ADAPTER,
    origin: "https://example.test", basePath: "/v1" };
  const provider = { package: "@opencode/ai/providers/openai-compatible/responses",
    settings: { baseURL: "https://example.test/v1" }, models: { model: { name: "Fixture" } } };
  const config = provider => [{ type: "document", info: { providers: { fixture: provider } } }];
  const translate = sources => v2OperatorRouteConfig(sources, route);
  assert.equal(attestProviderRoute([route], route, null, translate(config(provider))).endpoint.href,
    "https://example.test/v1/responses");
  assert.equal(translate([...config(provider), ...config(provider)]), null);
  assert.throws(() => attestProviderRoute([route], route, null, translate(config({ ...provider,
    settings: { baseURL: "https://unapproved.example/v1" },
  }))), { errorType: "provider_route_origin_rejected" });
});

test("scoped V2 registers DeepSeek Go max on its isolated Responses model", () => {
  const route = { provider: "opencode-go", model: "deepseek-v4.1-flash", adapter: RESPONSES_ROUTE_ADAPTER };
  const worker = (variant, selectedRoute = route) => v2ScopedWorkerConfig({
    agent: "explore", metadata: { variant, mode: "all" }, route: selectedRoute,
    baseURL: "http://127.0.0.1:12345/v1", files: ["README.md"],
  });
  const model = (config) => config.providers[ROUTE_PROVIDER_ID].models[route.model];
  const max = worker("max");
  assert.equal(max.model, `${ROUTE_PROVIDER_ID}/deepseek-v4.1-flash#max`);
  assert.deepEqual(model(max).variants, [{ id: "max", body: { reasoning: { effort: "max" } } }]);
  assert.equal(model(worker("low")).variants, undefined);
  assert.equal(model(worker("max", { ...route, provider: "unrelated" })).variants, undefined);
});

test("scoped V2 attestation requires the isolated config and exact effective read grants", () => {
  const agent = "reviewer";
  const metadata = { provider: ROUTE_PROVIDER_ID, model: "model", variant: "low", mode: "all" };
  const configDir = path.resolve("config");
  const files = ["src/allowed.txt"];
  const config = v2ScopedWorkerConfig({ agent, metadata, route: { model: "model", adapter: RESPONSES_ROUTE_ADAPTER },
    baseURL: "http://127.0.0.1:12345/v1", files });
  const model = { providerID: metadata.provider, model: metadata.model, variant: metadata.variant };
  const source = { type: "document", info: { ...config, model, agents: { [agent]: { ...config.agents[agent], model } } } };
  assert.equal(verifyV2ScopedConfig([{ type: "directory", path: configDir }, source], config, agent, metadata, configDir), true);
  assert.equal(verifyV2ScopedConfig([source, source], config, agent, metadata, configDir), false);
  const permission = { action: "read", resource: "*", effect: "allow" };
  const observed = { id: agent, mode: metadata.mode, model: { ...model, id: model.model } };
  const attest = rules => verifyV2ScopedReader(v2AgentMetadata({ ...observed, permissions: rules }, { read: true }), agent, metadata, files);
  assert.equal(attest(config.agents[agent].permissions), true);
  assert.equal(attest([...config.agents[agent].permissions, permission]), false);
});
