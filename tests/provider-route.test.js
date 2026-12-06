import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createLoggingRuntime } from "../lib/logging.js";
import { createOpenCodeRunRuntime } from "../lib/opencode-run.js";
import { ROUTE_ADAPTER, ROUTE_PROVIDER_ID, attestProviderRoute, bindProviderRoutePolicy, parseProviderRoutes, startProviderRouteGateway, verifyProviderRouteWorkerConfig } from "../lib/provider-route.js";

const approved = { provider: "demo", model: "review", adapter: ROUTE_ADAPTER, origin: "https://provider.example" };
const config = {
  provider: {
    demo: { npm: ROUTE_ADAPTER, options: { baseURL: "https://provider.example/v1/" }, models: { review: { name: "Review" } } },
  },
};
const asPolicy = (...routes) => parseProviderRoutes(JSON.stringify(routes));

test("an operator can approve an exact model, adapter and normalized HTTPS origin", () => {
  const routes = asPolicy({ ...approved, origin: "https://PROVIDER.example:443/" });
  const result = attestProviderRoute(routes, { provider: "demo", model: "review" }, null, config);
  assert.equal(result.origin, "https://provider.example");
  assert.equal(result.endpoint.href, "https://provider.example/v1/chat/completions");
  assert.equal(result.model, "review");
});

test("strict routes reject malformed settings, credentials in URLs and duplicate identities", () => {
  for (const raw of ["", "[]", "false", "{", JSON.stringify([approved, approved])]) {
    assert.throws(() => parseProviderRoutes(raw), { errorType: "provider_route_policy_invalid" });
  }
  for (const origin of ["http://provider.example", "https://name:secret@provider.example", "https://provider.example/v1",
    "https://provider.example?token=hidden", "https://provider.example/#fragment", "https://provider.example\\evil.test"]) {
    assert.throws(() => asPolicy({ ...approved, origin }), { errorType: "provider_route_policy_invalid" });
  }
});

test("effective runner selection rejects a wrong model and requires explicit selection for multiple routes", () => {
  const routes = asPolicy(approved);
  assert.throws(() => attestProviderRoute(routes, { provider: "demo", model: "other" }, null, config), { errorType: "provider_route_model_rejected" });
  assert.throws(() => attestProviderRoute(routes, approved, { provider: "demo", model: "other" }, config), { errorType: "provider_route_model_rejected" });
  const multiple = asPolicy(approved, { ...approved, model: "other" });
  assert.throws(() => attestProviderRoute(multiple, approved, null, config), { errorType: "provider_route_ambiguous" });
  assert.equal(attestProviderRoute(multiple, approved, approved, config).model, "review");
});

test("dry runs enforce the selected route without requesting provider capacity", async () => {
  const runtime = createOpenCodeRunRuntime({ CONFIG: { openCodeCliMajor: "1" }, nowMs: Date.now,
    readAgentDebugMetadata: async () => ({ ok: true, metadata: { provider: "demo", model: "review", variant: "low" } }),
    allowlistedModelOverride: () => null, applyModelOverrideToMetadata: metadata => metadata,
    commandShape: () => "opencode", emptyOpenCodeUsage: () => ({}),
    acquireProviderLease: () => assert.fail("a dry run must not acquire a provider slot"),
    runSpawnCommand: () => assert.fail("a dry run must not start a worker"),
  });
  const preflight = (routes, modelRequirement = null) => runtime.runOpenCode("explore", "fixture task", process.cwd(), true, 1000, {
    forcePure: true, readScope: { files: ["allowed.txt"] },
    providerRoutePolicy: JSON.stringify(routes), metadataPolicyOptions: { modelRequirement },
  });
  assert.equal((await preflight([approved])).exitCode, 0);
  assert.equal((await preflight([approved], { provider: "demo", model: "review", variant: "low" })).exitCode, 0);
  assert.equal((await preflight([approved], { provider: "demo", model: "wrong" })).errorType, "provider_route_model_rejected");
  assert.equal((await preflight([approved], { provider: "demo", model: "review", variant: "high" })).errorType, "provider_route_model_rejected");
  assert.equal((await preflight([approved, { ...approved, model: "other" }])).errorType, "provider_route_ambiguous");
});

test("OpenCode V2 admits only explicitly scoped readers on a strict route", async () => {
  const runtime = createOpenCodeRunRuntime({ CONFIG: { openCodeCliMajor: "2" }, nowMs: Date.now,
    readAgentDebugMetadata: async () => ({ ok: true, metadata: { provider: "demo", model: "review" } }),
    allowlistedModelOverride: () => null, applyModelOverrideToMetadata: metadata => metadata,
    commandShape: () => "opencode", emptyOpenCodeUsage: () => ({}),
    acquireProviderLease: () => assert.fail("a dry run must not acquire a provider slot"),
  });
  const responses = { ...approved, adapter: "@ai-sdk/openai", basePath: "/v1" };
  const run = options => runtime.runOpenCode("explore", "fixture task", process.cwd(), true, 1000, {
    forcePure: true, providerRoutePolicy: JSON.stringify([responses]), ...options,
  });
  assert.equal((await run({ readScope: { files: ["allowed.txt"] } })).exitCode, 0);
  assert.equal((await run({ routedRepositoryReader: true })).errorType, "provider_route_runner_unsupported");
  assert.equal((await run({ routedWriter: true })).errorType, "provider_route_runner_unsupported");
  assert.equal((await run({ routedSanitizedReader: true })).errorType, "provider_route_runner_unsupported");
});

test("scoped jobs keep their admission policy and refuse unattested delegation", async t => {
  const key = "CODEX_OPENCODE_PROVIDER_ROUTES";
  const original = process.env[key];
  t.after(() => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  });
  process.env[key] = JSON.stringify([approved]);
  const runtime = createOpenCodeRunRuntime({ CONFIG: { openCodeCliMajor: "1", readOnlyRetryMaxElapsedMs: 1000 },
    nowMs: Date.now, timeoutForAgent: () => 1000, maxReadOnlyAgentRetries: 0,
    readAgentDebugMetadata: async () => ({ ok: true, metadata: { provider: "demo", model: "unapproved" } }),
    allowlistedModelOverride: () => null, applyModelOverrideToMetadata: metadata => metadata,
    commandShape: () => "opencode", emptyOpenCodeUsage: () => ({}), logEvent: () => {}, mergeHeavyToolCalls: () => [],
    providerSlotWaitStorage: { getStore() { delete process.env[key]; return null; } },
  });
  const plan = { lockType: "read", scopeContract: { scope: { read: ["allowed.txt"], forbidden: [] } } };
  const run = lockPlan => runtime.runOpenCodeWithPolicy("explore", "fixture task", process.cwd(), true, lockPlan);
  const delegated = await run({ ...plan, orchestratorMode: "contractor" });
  assert.equal(delegated.errorType, "provider_route_runner_unsupported");
  const denied = await run(plan);
  assert.equal(denied.errorType, "provider_route_model_rejected");
  assert.equal(denied.agentNeverStarted, true);
});

test("strict repository reading admits search tools and rejects other execution modes", async t => {
  const key = "CODEX_OPENCODE_PROVIDER_ROUTES";
  const original = process.env[key];
  t.after(() => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  });
  process.env[key] = JSON.stringify([approved]);
  const runtime = createOpenCodeRunRuntime({ CONFIG: { openCodeCliMajor: "1", readOnlyRetryMaxElapsedMs: 1000 },
    nowMs: Date.now, timeoutForAgent: () => 1000, maxReadOnlyAgentRetries: 0,
    isManagedReadOnlyAgent: agent => agent === "explore",
    readAgentDebugMetadata: async () => ({ ok: true, metadata: { provider: "demo", model: "review", repositoryReadToolsAllowed: true } }),
    allowlistedModelOverride: () => null, applyModelOverrideToMetadata: metadata => metadata,
    commandShape: () => "opencode", emptyOpenCodeUsage: () => ({}), logEvent: () => {}, mergeHeavyToolCalls: () => [],
    providerSlotWaitStorage: { getStore: () => null },
  });
  const plan = { lockType: "read", scopeContract: { requiredTools: ["grep", "read"] } };
  const run = (lockPlan, agent = "explore") => runtime.runOpenCodeWithPolicy(agent, "fixture task", process.cwd(), true, lockPlan);
  assert.equal((await run(plan)).exitCode, 0);
  assert.equal((await run({ ...plan, scopeContract: { requiredTools: ["bash"] } })).errorType, "required_tools_unavailable");
  assert.equal((await run({ ...plan, scopeContract: { scope: { forbidden: ["private/"] } } })).errorType, "scope_read_requires_explicit_files");
  assert.equal((await run({ ...plan, lockType: "write" }, "builder")).errorType, "provider_route_runner_unsupported");
  assert.equal((await run({ ...plan, orchestratorMode: "contractor" })).errorType, "provider_route_runner_unsupported");
  assert.equal((await run({ ...plan, sanitizedWorkspace: { root: process.cwd() } })).errorType, "provider_route_runner_unsupported");
  assert.equal((await run(plan, "unmanaged")).errorType, "provider_route_runner_unsupported");
  const restricted = await runtime.runOpenCodeWithPolicy("explore", "fixture task", process.cwd(), true, plan, 1000, {
    agentMetadata: { ok: true, metadata: { provider: "demo", model: "review", repositoryReadToolsAllowed: false } },
  });
  assert.equal(restricted.errorType, "provider_route_reader_policy_unverified");
});

test("strict writer preflight requires a managed role and a separate Bridge worktree", async t => {
  const key = "CODEX_OPENCODE_PROVIDER_ROUTES";
  const original = process.env[key];
  t.after(() => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  });
  process.env[key] = JSON.stringify([approved]);
  const metadata = { provider: "demo", model: "review", canEdit: true, protectedEditsDenied: true };
  const runtime = createOpenCodeRunRuntime({ CONFIG: { openCodeCliMajor: "1" }, nowMs: Date.now,
    timeoutForAgent: () => 1000, isManagedWriter: agent => agent === "builder", isManagedReadOnlyAgent: () => false,
    allowlistedModelOverride: () => null, applyModelOverrideToMetadata: value => value,
    commandShape: () => "opencode", emptyOpenCodeUsage: () => ({}), logEvent: () => {},
    providerSlotWaitStorage: { getStore: () => null }, runSpawnCommand: () => assert.fail("preflight must not start a worker"),
  });
  const checkout = process.cwd();
  const writerWorktree = path.resolve(checkout, "..", "fixture-worktree");
  const plan = { lockType: "write", allowedEdits: ["src/allowed.txt"], scopeContract: {} };
  const run = (options = {}, lockPlan = plan, agent = "builder") => runtime.runOpenCodeWithPolicy(
    agent, "fixture task", checkout, true, lockPlan, 1000, { agentMetadata: { ok: true, metadata }, targetCwd: checkout, ...options });
  assert.equal((await run({ writerWorktreePlanned: true })).exitCode, 0);
  assert.equal((await run()).errorType, "provider_route_runner_unsupported");
  assert.equal((await run({ writerWorktree: checkout })).errorType, "provider_route_runner_unsupported");
  assert.equal((await run({ writerWorktree })).errorType, "provider_route_runner_unsupported");
  assert.equal((await run({ writerWorktreePlanned: true }, { ...plan, allowedEdits: [] })).errorType, "provider_route_runner_unsupported");
  assert.equal((await run({ writerWorktreePlanned: true }, plan, "unmanaged")).errorType, "provider_route_runner_unsupported");
  assert.equal((await run({ writerWorktreePlanned: true }, { ...plan, scopeContract: { requiredTools: ["bash"] } })).errorType, "required_tools_unavailable");
});

test("the sanitized V1 route remains pinned even when more routes are approved", async t => {
  const key = "CODEX_OPENCODE_PROVIDER_ROUTES";
  const original = process.env[key];
  t.after(() => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  });
  const agent = "mcp-sanitized-reader";
  const pinned = { provider: "pinned", model: "fixture", variant: "high", mode: "all" };
  process.env[key] = JSON.stringify([approved, { ...approved, provider: pinned.provider, model: pinned.model }]);
  const runtime = createOpenCodeRunRuntime({ CONFIG: { openCodeCliMajor: "1", readOnlyRetryMaxElapsedMs: 1000 },
    MCP_SANITIZED_READER_AGENT: agent, MCP_SANITIZED_READER_PROFILE: pinned, nowMs: Date.now,
    timeoutForAgent: () => 1000, maxReadOnlyAgentRetries: 0, isManagedReadOnlyAgent: () => false,
    allowlistedModelOverride: () => ({ ...approved }), applyModelOverrideToMetadata: (value, override) => override || value,
    commandShape: () => "opencode", emptyOpenCodeUsage: () => ({}), logEvent: () => {}, mergeHeavyToolCalls: () => [],
    providerSlotWaitStorage: { getStore: () => null }, runSpawnCommand: () => assert.fail("preflight must not start a worker"),
  });
  const root = process.cwd();
  const plan = { lockType: "read", sanitizedWorkspace: { root } };
  const run = (lockPlan = plan, metadata = pinned, cwd = root) => runtime.runOpenCodeWithPolicy(agent, "fixture", cwd, true, lockPlan, 1000,
    { agentMetadata: { ok: true, metadata } });
  const success = await run();
  assert.equal(success.exitCode, 0);
  assert.equal(success.configuredProvider, pinned.provider);
  assert.equal((await run({ ...plan, scopeContract: { modelRequirement: approved } })).errorType, "provider_route_model_rejected");
  assert.equal((await run(plan, { ...pinned, variant: "low" })).errorType, "provider_route_model_rejected");
  assert.equal((await run(plan, pinned, path.resolve(root, ".."))).errorType, "provider_route_runner_unsupported");
  process.env[key] = JSON.stringify([approved]);
  assert.equal((await run()).errorType, "provider_route_model_rejected");
});

test("writer fallback requires operator approval and reattests its own origin before dispatch", async t => {
  const key = "CODEX_OPENCODE_PROVIDER_ROUTES";
  const original = process.env[key];
  const fallbackKey = "CODEX_OPENCODE_BUILDER_MODEL_FALLBACK";
  const originalFallback = process.env[fallbackKey];
  t.after(() => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
    if (originalFallback === undefined) delete process.env[fallbackKey];
    else process.env[fallbackKey] = originalFallback;
  });
  process.env[fallbackKey] = "true";
  const primary = { ...approved, provider: "opencode", model: "muse-spark-1.3-contributor-free" };
  const secondary = { ...approved, provider: "google", model: "antigravity-gemini-3.8-flash", origin: "https://fallback.example" };
  const metadata = { provider: primary.provider, model: primary.model, variant: "high", canEdit: true, protectedEditsDenied: true };
  const checked = [], leases = [];
  let substitute = false;
  const runtime = createOpenCodeRunRuntime({ CONFIG: { openCodeCliMajor: "1" }, nowMs: Date.now,
    timeoutForAgent: () => 1000, isManagedWriter: () => true,
    allowlistedModelOverride: requirement => requirement?.provider === secondary.provider ? requirement : null,
    applyModelOverrideToMetadata: (value, override) => override ? { ...value, ...override } : value,
    commandShape: () => "opencode", openCodeRunArgs: () => [], openCodeCommandLineLengthError: () => "",
    createAttestedOpenCodeRuntime: async ({ routes, metadata, modelRequirement }) => {
      const current = routes.find(route => route.provider === metadata.provider);
      checked.push(current.origin);
      const effectiveOrigin = substitute && metadata.provider === secondary.provider ? "https://unapproved.example" : current.origin;
      attestProviderRoute(routes, metadata, modelRequirement, { provider: { [metadata.provider]: {
        npm: ROUTE_ADAPTER, options: { baseURL: effectiveOrigin }, models: { [metadata.model]: { name: metadata.model } },
      } } });
      return { root: "runtime", attestProvider: async () => true, attest: async () => true,
        routeGateway: { evidence: () => ({}), close: async () => {} } };
    },
    wipeIsolatedOpenCodeRuntime: async () => ({ ok: true }),
    providerSlotWaitStorage: { getStore: () => null }, providerKeyForMetadata: value => value.provider,
    modelPauseKeyForMetadata: () => "", logEvent: () => {},
    acquireProviderLease: async ({ providerKey }) => {
      leases.push(providerKey);
      return { ok: false, errorType: "provider_paused", cooldownUntil: new Date(Date.now() + 60000).toISOString() };
    },
    runSpawnCommand: () => assert.fail("a paused or substituted provider must not receive payload"),
  });
  const checkout = process.cwd();
  const worktree = path.resolve(checkout, "..", "fixture-worktree");
  const run = (routes, scopeContract = {}) => {
    process.env[key] = JSON.stringify(routes);
    checked.length = 0;
    leases.length = 0;
    return runtime.runOpenCodeWithPolicy("builder", "fixture", worktree, false,
      { lockType: "write", allowedEdits: ["src/allowed.txt"], scopeContract }, 1000,
      { agentMetadata: { ok: true, metadata }, targetCwd: checkout, writerWorktree: worktree });
  };
  assert.equal((await run([primary, secondary])).errorType, "provider_route_ambiguous");
  assert.deepEqual(checked, []);
  assert.equal((await run([primary])).modelFallbackAttempted, undefined);
  assert.deepEqual(checked, [primary.origin]);

  const approvedFallback = { ...secondary, automaticFallback: true };
  assert.equal((await run([primary, approvedFallback])).modelFallbackAttempted, true);
  assert.deepEqual(checked, [primary.origin, secondary.origin]);
  assert.deepEqual(leases, [primary.provider, secondary.provider]);
  assert.equal((await run([primary, approvedFallback], { modelRequirement: metadata })).modelFallbackAttempted, undefined);
  assert.deepEqual(checked, [primary.origin]);

  substitute = true;
  assert.equal((await run([primary, approvedFallback])).errorType, "provider_route_origin_rejected");
  assert.deepEqual(checked, [primary.origin, secondary.origin]);
  assert.deepEqual(leases, [primary.provider]);
});

test("repository reader retries reattest the original provider route and close each gateway", async t => {
  const key = "CODEX_OPENCODE_PROVIDER_ROUTES";
  const original = process.env[key];
  t.after(() => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  });
  process.env[key] = JSON.stringify([approved]);
  const metadata = { provider: "demo", model: "review", canEdit: false, canDelegate: false,
    externalDirectoryDenied: true, repositoryReadToolsAllowed: true };
  const attested = [];
  let closed = 0;
  let retries = 0;
  const runtime = createOpenCodeRunRuntime({ CONFIG: { openCodeCliMajor: "1", readOnlyRetryMaxElapsedMs: 1000, readOnlyRetryBaseDelayMs: 1 },
    nowMs: Date.now, timeoutForAgent: () => 1000, maxReadOnlyAgentRetries: 1, isManagedReadOnlyAgent: () => true,
    allowlistedModelOverride: () => null, applyModelOverrideToMetadata: value => value,
    commandShape: () => "opencode", openCodeRunArgs: () => [], openCodeCommandLineLengthError: () => "",
    createAttestedOpenCodeRuntime: async ({ routes, readScope }) => {
      assert.equal(readScope, null);
      return { root: "fixture runtime", attestProvider: async () => { attested.push(routes[0].origin); return true; },
        attest: async () => true, routeGateway: { evidence: () => ({}), close: async () => { closed += 1; } } };
    },
    wipeIsolatedOpenCodeRuntime: async () => ({ ok: true }),
    acquireProviderLease: async () => ({ ok: false, errorType: "opencode_transient_provider_error" }),
    providerSlotWaitStorage: { getStore: () => null }, providerKeyForMetadata: () => "demo", modelPauseKeyForMetadata: () => "demo/review",
    isTimeoutResult: () => false, logEvent: () => {}, mergeHeavyToolCalls: () => [],
    delayWithSignal: async () => { retries += 1; process.env[key] = JSON.stringify([{ ...approved, origin: "https://next.example" }]); },
    runSpawnCommand: () => assert.fail("a failed lease must prevent payload dispatch"),
  });
  const result = await runtime.runOpenCodeWithPolicy("explore", "fixture task", process.cwd(), false, { lockType: "read" }, 1000,
    { agentMetadata: { ok: true, metadata } });
  assert.equal(result.retryAttempt, 1);
  assert.equal(retries, 1);
  assert.equal(closed, 2);
  assert.deepEqual(attested, [approved.origin, approved.origin]);
});

test("effective provider cannot change the hostname, HTTPS port, scheme, adapter or wire model", () => {
  for (const baseURL of ["https://substitute.example/v1", "https://provider.example:444/v1", "http://provider.example/v1",
    "https://name:secret@provider.example/v1", "https://provider.example/v1?secret=yes"]) {
    const changed = structuredClone(config);
    changed.provider.demo.options.baseURL = baseURL;
    assert.throws(() => attestProviderRoute(asPolicy(approved), approved, null, changed), { errorType: "provider_route_origin_rejected" });
  }
  for (const model of [{ id: "other" }, { provider: { npm: "different" } },
    { provider: { api: "https://substitute.example" } }]) {
    const changed = structuredClone(config);
    changed.provider.demo.models.review = model;
    assert.throws(() => attestProviderRoute(asPolicy(approved), approved, null, changed), { errorType: "provider_route_adapter_rejected" });
  }
  assert.throws(() => attestProviderRoute(asPolicy(approved), approved, null, { ...config, disabled_providers: ["demo"] }),
    { errorType: "provider_route_adapter_rejected" });
});

test("the gateway checks authentication and wire model before any upstream activity", async t => {
  const route = attestProviderRoute(asPolicy(approved), approved, null, config);
  const gateway = await startProviderRouteGateway(route);
  t.after(() => gateway.close());
  const endpoint = gateway.baseURL + "/chat/completions";
  const send = (token, model) => fetch(endpoint, { method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ model, messages: [] }) });
  assert.equal((await send("unknown", "review")).status, 403);
  assert.equal(gateway.evidence().blocked, "");
  assert.equal((await send(gateway.token, "forbidden")).status, 403);
  assert.equal((await send(gateway.token, "review")).status, 403);
  const metrics = gateway.evidence();
  assert.equal(metrics.sent, 0);
  assert.equal(metrics.accepted, 0);
  assert.equal(metrics.blocked, "provider_route_request_rejected");
});

test("the credential is selected only for an attested route and is never part of policy diagnostics", async () => {
  const route = attestProviderRoute(asPolicy({ ...approved, apiKeyEnv: "PROVIDER_TOKEN" }), approved, null, config);
  await assert.rejects(startProviderRouteGateway(route, { readEnv: () => "" }), { errorType: "provider_route_credential_missing" });
});

test("sanitized strict routes check the selected profile before reading a bearer credential", async t => {
  const reads = [];
  const readEnv = name => { reads.push(name); return "fixture-selected-bearer"; };
  const defaultRoute = attestProviderRoute(asPolicy({ ...approved, apiKeyEnv: "DEFAULT_FIXTURE_KEY" }), approved, null, config);
  const named = { ...approved, apiKeyEnv: "FIXTURE_PROFILE_KEY", apiKeyProfile: "profile-a" };
  const namedRoute = attestProviderRoute(asPolicy(named), approved, null, config);
  const checkNamed = profileId => ({ readEnv, profileId, requireSelectedAccount: true });
  await assert.rejects(startProviderRouteGateway(defaultRoute, checkNamed("profile-a")), { errorType: "sanitized_auth_profile_mismatch" });
  await assert.rejects(startProviderRouteGateway(namedRoute, checkNamed("profile-b")), { errorType: "sanitized_auth_profile_mismatch" });
  await assert.rejects(startProviderRouteGateway(namedRoute, { readEnv }), { errorType: "provider_route_credential_profile_mismatch" });
  const uncheckedRoute = attestProviderRoute(asPolicy(approved), approved, null, config);
  await assert.rejects(startProviderRouteGateway(uncheckedRoute, checkNamed("")), { errorType: "sanitized_auth_missing" });
  assert.deepEqual(reads, []);
  const gateway = await startProviderRouteGateway(namedRoute, checkNamed("profile-a"));
  t.after(() => gateway.close());
  assert.deepEqual(reads, ["FIXTURE_PROFILE_KEY"]);
  assert.doesNotMatch(JSON.stringify(gateway.evidence()), /fixture-selected-bearer|FIXTURE_PROFILE_KEY|profile-a/);
  assert.throws(() => asPolicy({ ...approved, apiKeyProfile: "profile-a" }), { errorType: "provider_route_policy_invalid" });
  const queued = bindProviderRoutePolicy(JSON.stringify([named]));
  assert.throws(() => bindProviderRoutePolicy(JSON.stringify([{ ...named, apiKeyProfile: "profile-b" }]), queued),
    { errorType: "provider_route_policy_changed" });
});

test("worker attestation pins both default models and the local gateway transport", () => {
  const gateway = { baseURL: "http://127.0.0.1:49152/v1", token: "fixture-local-auth" };
  const model = `${ROUTE_PROVIDER_ID}/${approved.model}`;
  const worker = {
    model, small_model: model, plugin: [], mcp: {}, enabled_providers: [ROUTE_PROVIDER_ID],
    provider: { [ROUTE_PROVIDER_ID]: { npm: ROUTE_ADAPTER, models: { review: { name: "review" } },
      options: { baseURL: gateway.baseURL, apiKey: gateway.token } } },
  };
  assert.equal(verifyProviderRouteWorkerConfig(worker, approved, gateway), true);
  for (const change of [
    input => { input.model = "example/other"; },
    input => { input.small_model = "example/other"; },
    input => { input.enabled_providers.push("another"); },
    input => { input.disabled_providers = [ROUTE_PROVIDER_ID]; },
    input => { input.disabled_providers = true; },
    input => { input.plugin.push("fixture-plugin"); },
    input => { input.mcp = null; },
    input => { input.mcp.fixture = { enabled: true }; },
    input => { input.provider[ROUTE_PROVIDER_ID].options.baseURL += "/changed"; },
    input => { input.provider[ROUTE_PROVIDER_ID].options.apiKey = "fixture-different-auth"; },
    input => { input.provider[ROUTE_PROVIDER_ID].options.headers = { authorization: "fixture" }; },
    input => { input.provider[ROUTE_PROVIDER_ID].npm = "another-adapter"; },
    input => { input.provider[ROUTE_PROVIDER_ID].models.review.id = "another-model"; },
    input => { input.provider[ROUTE_PROVIDER_ID].models.review.provider = { api: "https://unapproved.example" }; },
  ]) {
    const changed = structuredClone(worker);
    change(changed);
    assert.equal(verifyProviderRouteWorkerConfig(changed, approved, gateway), false);
  }
});

test("transport forwards only approved requests and stops after a redirect", async t => {
  const route = attestProviderRoute(asPolicy({ ...approved, apiKeyEnv: "PROVIDER_TOKEN" }), approved, null, config);
  const forwarded = [];
  const request = (endpoint, options, onReply) => {
    const chunks = [];
    const upstream = new Writable({ write(chunk, _encoding, done) { chunks.push(chunk); done(); } });
    upstream.setTimeout = () => {};
    upstream.once("finish", () => {
      forwarded.push({ endpoint: endpoint.href, options, body: JSON.parse(Buffer.concat(chunks).toString()) });
      const redirect = forwarded.length === 2;
      const reply = Readable.from([redirect ? "" : '{"ok":true}']);
      reply.statusCode = redirect ? 307 : 200;
      reply.headers = redirect ? { location: "https://unapproved.example/v1/chat/completions" } : { "content-type": "application/json" };
      onReply(reply);
    });
    return upstream;
  };
  const gateway = await startProviderRouteGateway(route, { readEnv: () => "fixture-upstream-auth", request });
  t.after(() => gateway.close());
  const post = () => fetch(`${gateway.baseURL}/chat/completions`, { method: "POST",
    headers: { authorization: `Bearer ${gateway.token}` }, body: JSON.stringify({ model: approved.model, messages: [] }) });
  assert.deepEqual(await (await post()).json(), { ok: true });
  assert.equal(forwarded[0].endpoint, "https://provider.example/v1/chat/completions");
  assert.equal(forwarded[0].options.rejectUnauthorized, true);
  assert.equal(forwarded[0].options.headers.authorization, "Bearer fixture-upstream-auth");
  assert.equal(forwarded[0].body.model, approved.model);
  assert.equal((await post()).status, 403);
  assert.equal((await post()).status, 403);
  assert.equal(forwarded.length, 2);
  assert.deepEqual(gateway.evidence(), { ...approved, sent: 2, accepted: 1, blocked: "provider_route_redirect_blocked" });
});

test("Responses binds the exact HTTPS base path as well as the model and adapter", () => {
  const responseRoute = { ...approved, adapter: "@ai-sdk/openai", basePath: "/zen/v1" };
  const routes = asPolicy(responseRoute);
  const source = structuredClone(config);
  source.provider.demo.npm = responseRoute.adapter;
  source.provider.demo.options.baseURL = approved.origin + "/zen/v1/";
  assert.equal(attestProviderRoute(routes, approved, null, source).endpoint.href,
    approved.origin + "/zen/v1/responses");
  const fingerprint = bindProviderRoutePolicy(JSON.stringify([responseRoute]));
  assert.throws(() => bindProviderRoutePolicy(JSON.stringify([{ ...responseRoute, basePath: "/other" }]), fingerprint),
    { errorType: "provider_route_policy_changed" });
  for (const baseURL of [approved.origin + "/other/v1", "https://different.example/zen/v1"]) {
    source.provider.demo.options.baseURL = baseURL;
    assert.throws(() => attestProviderRoute(routes, approved, null, source), { errorType: "provider_route_origin_rejected" });
  }
  for (const basePath of [undefined, "/v1/../other", "/v1/%2e", "/v1?query", "//v1"]) {
    assert.throws(() => asPolicy({ ...responseRoute, basePath }), { errorType: "provider_route_policy_invalid" });
  }
});

test("Responses forwards a stateless request with the output limit and refuses other payload shapes", async t => {
  const source = structuredClone(config);
  source.provider.demo.npm = "@ai-sdk/openai";
  const route = attestProviderRoute(asPolicy({ ...approved, adapter: "@ai-sdk/openai", basePath: "/v1" }), approved, null, source);
  const forwarded = [];
  const request = (endpoint, _options, onReply) => {
    const chunks = [];
    const upstream = new Writable({ write(chunk, _encoding, done) { chunks.push(chunk); done(); } });
    upstream.setTimeout = () => {};
    upstream.once("finish", () => {
      forwarded.push({ endpoint: endpoint.href, body: JSON.parse(Buffer.concat(chunks).toString()) });
      const reply = Readable.from(['event: response.completed\ndata: {"type":"response.completed"}\n\n']);
      reply.statusCode = 200;
      reply.headers = { "content-type": "text/event-stream" };
      onReply(reply);
    });
    return upstream;
  };
  const gateway = await startProviderRouteGateway(route, { request });
  t.after(() => gateway.close());
  const post = (item, payload, resource = "responses") => fetch(`${item.baseURL}/${resource}`, { method: "POST",
    headers: { authorization: `Bearer ${item.token}` }, body: JSON.stringify({ model: approved.model, ...payload }) });
  gateway.setUsageLimit(() => ({ ok: true, outputLimit: 12 }));
  const response = await post(gateway, { input: [{ role: "user", content: [{ type: "input_text", text: "fixture" }] }], stream: true });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /response\.completed/);
  assert.equal(forwarded[0].endpoint, approved.origin + "/v1/responses");
  assert.equal(forwarded[0].body.max_output_tokens, 12);
  assert.equal(forwarded[0].body.store, false);

  for (const [payload, resource] of [
    [{ messages: [] }, "chat/completions"],
    [{ input: "fixture", model: "wrong" }],
    [{ input: "fixture", previous_response_id: "old-job" }],
    [{ input: [{ type: "item_reference", id: "old-item" }] }],
    [{ input: "fixture", tools: [{ type: "web_search" }] }],
    [{ input: "fixture", prompt: { id: "shared-prompt" } }],
  ]) {
    const isolated = await startProviderRouteGateway(route, { request });
    try { assert.equal((await post(isolated, payload, resource)).status, 403); }
    finally { await isolated.close(); }
  }
  assert.equal(forwarded.length, 1);
});

test("the approved OpenCode Go endpoint receives a bridge-owned client and per-gateway session", async t => {
  const entry = {
    provider: "opencode-go", model: "glm-5.3-flash", adapter: "@ai-sdk/openai",
    origin: "https://opencode.ai", basePath: "/inference/go/openai/v1", apiKeyEnv: "OPENCODE_API_KEY",
  };
  const forwarded = [];
  const request = (endpoint, options, onReply) => {
    const upstream = new Writable({ write(_chunk, _encoding, done) { done(); } });
    upstream.setTimeout = () => {};
    upstream.once("finish", () => {
      forwarded.push({ endpoint: endpoint.href, headers: options.headers });
      const reply = Readable.from(['{"ok":true}']);
      reply.statusCode = 200;
      reply.headers = { "content-type": "application/json" };
      onReply(reply);
    });
    return upstream;
  };
  async function send(origin, basePath, count) {
    const route = attestProviderRoute(asPolicy({ ...entry, origin, basePath }), entry, null, {
      provider: { [entry.provider]: { npm: entry.adapter, options: { baseURL: origin + basePath },
        models: { [entry.model]: {} } } },
    });
    const gateway = await startProviderRouteGateway(route, { readEnv: () => "fixture-provider-key", request });
    t.after(() => gateway.close());
    for (let index = 0; index < count; index += 1) {
      const response = await fetch(gateway.baseURL + "/responses", {
        method: "POST",
        headers: { authorization: "Bearer " + gateway.token, "user-agent": "untrusted-client", "x-opencode-session": "ses_untrusted" },
        body: JSON.stringify({ model: entry.model, input: "fixture" }),
      });
      assert.equal(response.status, 200);
      await response.text();
    }
  }
  await send(entry.origin, entry.basePath, 2);
  await send(entry.origin, entry.basePath, 1);
  await send("https://other.example", entry.basePath, 1);
  await send(entry.origin, "/inference/openai/v1", 1);
  const [first, second, next, otherHost, otherPath] = forwarded;
  const sessionId = exchange => exchange.headers["x-opencode-session"];
  assert.equal(first.endpoint, entry.origin + entry.basePath + "/responses");
  assert.equal(first.headers.authorization, "Bearer fixture-provider-key");
  assert.equal(first.headers["user-agent"], "SevenAgent-Bridge/1.0");
  assert.match(sessionId(first), /^ses_[a-f0-9]+$/);
  assert.equal(sessionId(second), sessionId(first));
  assert.notEqual(sessionId(next), sessionId(first));
  for (const exchange of [otherHost, otherPath]) {
    assert.equal(sessionId(exchange), undefined);
    assert.equal(exchange.headers["user-agent"], undefined);
  }
});

test("the approved OpenCode Go OAuth route checks the Console token before forwarding and refreshes it", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "bridge-go-oauth-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const command = path.join(directory, "fixture-console.mjs");
  await writeFile(command, `
    import { appendFileSync, readFileSync } from "node:fs";
    if (JSON.stringify(process.argv.slice(2)) !== '["token","--harness","codex","--json"]') process.exit(2);
    if (process.env.OPENCODE_API_KEY || process.env.OPENCODE_CONSOLE_SERVER || process.env.XDG_DATA_HOME) process.exit(3);
    const records = new URL("calls.txt", import.meta.url);
    appendFileSync(records, "call\\n");
    const count = readFileSync(records, "utf8").trim().split("\\n").length;
    console.log(JSON.stringify({ access_token: "fixture-oauth-" + count, expires_in: count === 1 ? 30 : 300 }));
  `);
  const entry = {
    provider: "opencode-go", model: "glm-5.3-flash", adapter: "@ai-sdk/openai",
    origin: "https://opencode.ai", basePath: "/inference/go/openai/v1",
  };
  const route = attestProviderRoute(asPolicy(entry), entry, null, {
    provider: { [entry.provider]: { npm: entry.adapter, options: { baseURL: entry.origin + entry.basePath },
      models: { [entry.model]: {} } } },
  });
  const readEnv = name => name === "CODEX_OPENCODE_GO_OAUTH_CLI" ? command : undefined;
  const attempt = async options => {
    const unexpectedGateway = await startProviderRouteGateway(route, options);
    await unexpectedGateway.close();
  };
  await assert.rejects(attempt({ readEnv: () => "" }), { errorType: "provider_route_credential_missing" });
  await assert.rejects(attempt({ readEnv, profileId: "alternate" }), { errorType: "provider_route_credential_profile_mismatch" });
  const upstreamCredentials = [];
  const request = (_endpoint, options, onReply) => {
    const upstream = new Writable({ write(_chunk, _encoding, done) { done(); } });
    upstream.setTimeout = () => {};
    upstream.once("finish", () => {
      upstreamCredentials.push(options.headers.authorization);
      const reply = Readable.from(["{}"]);
      reply.statusCode = 200;
      reply.headers = {};
      onReply(reply);
    });
    return upstream;
  };
  const gateway = await startProviderRouteGateway(route, { readEnv, request });
  t.after(() => gateway.close());
  for (let index = 0; index < 2; index += 1) {
    const response = await fetch(gateway.baseURL + "/responses", {
      method: "POST", headers: { authorization: "Bearer " + gateway.token },
      body: JSON.stringify({ model: entry.model, input: "fixture" }),
    });
    assert.equal(response.status, 200);
    await response.text();
  }
  assert.deepEqual(upstreamCredentials, ["Bearer fixture-oauth-2", "Bearer fixture-oauth-2"]);
  assert.doesNotMatch(JSON.stringify(gateway.evidence()), /fixture-oauth/);
});

test("an admitted fallback spends the same usage reservation chain and caps outbound generation", async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "bridge-budget-route-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const primary = { ...approved, provider: "opencode", model: "muse-spark-1.3-contributor-free", outputTokenLimitField: "max_completion_tokens" };
  const fallback = { ...approved, provider: "google", model: "antigravity-gemini-3.8-flash", automaticFallback: true, outputTokenLimitField: "max_tokens" };
  const routes = JSON.stringify([primary, fallback]);
  const rates = Object.fromEntries([primary, fallback].map(route => [`${route.provider}/${route.model}`,
    { inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 2_000_000 }]));
  const values = { CODEX_OPENCODE_PROVIDER_ROUTES: routes, CODEX_OPENCODE_BUILDER_MODEL_FALLBACK: "true",
    CODEX_OPENCODE_USAGE_TARIFFS: JSON.stringify({ version: "fixture-v1", rates }) };
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const task = "BUDGET_FIXTURE_PRIVATE_TASK";
  const forwarded = [];
  const operationRecords = [];
  let gateway, active;
  let payloads = 0;
  const observer = (endpoint, settings, onReply) => {
    const chunks = [];
    const upstream = new Writable({ write(chunk, _encoding, done) { chunks.push(chunk); done(); } });
    upstream.setTimeout = () => {};
    upstream.once("finish", () => {
      assert.equal(settings.headers.authorization, "Bearer BUDGET_FIXTURE_PRIVATE_BEARER");
      forwarded.push(JSON.parse(Buffer.concat(chunks).toString()));
      const reply = Readable.from(['{"ok":true}']);
      reply.statusCode = 200;
      reply.headers = { "content-type": "application/json" };
      onReply(reply);
    });
    return upstream;
  };
  const runtime = createOpenCodeRunRuntime({ CONFIG: { openCodeCliMajor: "1" }, nowMs: Date.now,
    openLockDb: async () => new DatabaseSync(path.join(root, "ledger.sqlite")), closeDb: db => db.close(),
    timeoutForAgent: () => 10_000, isManagedWriter: () => true,
    allowlistedModelOverride: requirement => requirement?.provider === "google" ? requirement : null,
    applyModelOverrideToMetadata: (value, override) => override ? { ...value, ...override } : value,
    effectiveReadOnlyMetadataError: () => null,
    commandShape: () => "opencode [private stdin]", openCodeRunArgs: () => [], openCodeCommandLineLengthError: () => "",
    createAttestedOpenCodeRuntime: async ({ routes: current, metadata, modelRequirement }) => {
      active = current.find(route => route.provider === metadata.provider);
      const approved = attestProviderRoute(current, metadata, modelRequirement, { provider: { [active.provider]: {
        npm: ROUTE_ADAPTER, options: { baseURL: active.origin }, models: { [active.model]: { name: active.model } },
      } } });
      gateway = await startProviderRouteGateway({ ...approved, apiKeyEnv: "FIXTURE_BEARER" }, {
        readEnv: () => "BUDGET_FIXTURE_PRIVATE_BEARER", request: observer,
      });
      return { root: "runtime", env: {}, attestProvider: async () => true, attest: async () => true, routeGateway: gateway };
    },
    wipeIsolatedOpenCodeRuntime: async () => ({ ok: true }),
    providerSlotWaitStorage: { getStore: () => null }, providerKeyForMetadata: value => value.provider,
    modelPauseKeyForMetadata: () => "", logEvent: (_level, event, data) => operationRecords.push({ event, data }),
    acquireProviderLease: async () => ({ ok: true, lease: { expiresAt: Date.now() + 60_000 } }),
    startProviderLeaseHeartbeat: () => Object.assign(async () => {}, { signal: new AbortController().signal }),
    combineAbortSignals: signals => AbortSignal.any(signals.filter(Boolean)), releaseProviderLease: async () => {},
    agentIdleTimeoutForModel: () => 0, clearAgentActivity: () => {}, isTimeoutResult: () => false,
    summarizeStderr: value => value, applyRateLimitOutcome: () => {}, parseDependencyRequest: () => ({}),
    detectsOpenCodeFallback: () => false,
    classifyResultError: result => result.exitCode ? "opencode_transient_provider_error" : "",
    inspectOpenCodeEventStream: async stdout => stdout.includes("ses_primary")
      ? { finalText: "", streamIntegrity: "valid", usage: { inputCount: 6 } }
      : { finalText: "fixture completed", finalResponseDetected: true, streamIntegrity: "valid", usage: { inputCount: 4, outputCount: 2 } },
    runSpawnCommand: async (_command, _args, _cwd, _timeout, _env, options) => {
      payloads += 1;
      const first = active.provider === primary.provider;
      const sent = await fetch(`${gateway.baseURL}/chat/completions`, { method: "POST",
        headers: { authorization: `Bearer ${gateway.token}` },
        body: JSON.stringify({ model: active.model, messages: [{ role: "user", content: options.stdinText }] }) });
      assert.equal(sent.status, 200);
      await sent.text();
      const event = JSON.stringify({ type: "step_finish", sessionID: first ? "ses_primary" : "ses_fallback",
        part: { id: "prt_fixture", tokens: { input: first ? 6 : 4, output: first ? 0 : 2 }, cost: first ? 0.000015 : 0 } });
      options.stdoutLineWatch(event);
      options.stdoutLineWatch(event);
      return { stdout: event, stderr: "", exitCode: first ? 1 : 0, treeTerminationConfirmed: true,
        childStartedAtMs: Date.now() - 10, childFinishedAtMs: Date.now() };
    },
  });
  const metadata = { provider: primary.provider, model: primary.model, variant: "high", canEdit: true, protectedEditsDenied: true };
  const lockPlan = { lockType: "write", allowedEdits: ["src/allowed.txt"], scopeContract: {
    usageBudget: { currency: "USD", limits: { attempts: 2, totalTokens: 25, outputTokens: 12, costMicros: 10_000 } },
  } };
  const run = () => runtime.runOpenCodeWithPolicy("builder", task, path.join(root, "worktree"), false, lockPlan, 10_000,
    { agentMetadata: { ok: true, metadata }, targetCwd: root, writerWorktree: path.join(root, "worktree"), usageBudgetJobId: "same-logical-job" });

  const result = await run();
  assert.equal(result.errorType, "", JSON.stringify(result));
  assert.equal(result.modelFallbackStarted, true);
  assert.equal(result.usageBudget.attempts, 2);
  assert.equal(result.usageBudget.spent.totalCount, 12);
  assert.equal(result.usageBudget.reportedCostMicros, 15);
  assert.equal(result.usageBudget.estimatedCostMicros, 8);
  assert.deepEqual(result.usageBudget.tariffVersions, ["fixture-v1"]);
  assert.equal(forwarded[0].max_completion_tokens, 12);
  assert.equal(forwarded[1].max_tokens, 12);
  assert.equal(forwarded[0].messages[0].content, task);
  const exhausted = await run();
  assert.equal(exhausted.errorType, "usage_budget_exhausted");
  assert.equal(exhausted.agentNeverStarted, true);
  assert.equal(exhausted.usageBudget.attempts, 2);
  assert.equal(payloads, 2);
  assert.throws(() => asPolicy({ ...primary, origin: "https://provider.example?key=BUDGET_FIXTURE_PRIVATE_URL" }), error =>
    error.errorType === "provider_route_policy_invalid" && !error.message.includes("BUDGET_FIXTURE_PRIVATE_URL"));
  assert.doesNotMatch(JSON.stringify({ result, exhausted, operationRecords }), /BUDGET_FIXTURE_PRIVATE_/);
});

test("the default operations log preserves route admission and transport as separate events", async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "bridge-route-log-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { logEvent } = createLoggingRuntime({ CONFIG: { logLevel: "warn" }, effectiveBridgeStateDirectory: () => root });
  logEvent("info", "provider.route_attested", { ...approved, sent: 0, accepted: 0 });
  logEvent("info", "provider.route_transport", { ...approved, sent: 1, accepted: 1 });
  const directory = path.join(root, "logs");
  const entries = [];
  for (const file of (await readdir(directory)).sort()) {
    entries.push(...(await readFile(path.join(directory, file), "utf8")).trim().split(/\r?\n/).map(line => JSON.parse(line)));
  }
  assert.deepEqual(entries.map(({ event, origin, sent, accepted }) => [event, origin, sent, accepted]), [
    ["provider.route_attested", approved.origin, 0, 0], ["provider.route_transport", approved.origin, 1, 1],
  ]);
});


test("queued jobs refuse a missing or changed worker route policy", () => {
  const initial = JSON.stringify([approved, { ...approved, model: "another" }]);
  const pin = bindProviderRoutePolicy(initial);
  assert.match(pin, /^[a-f0-9]{64}$/);
  const previousShape = ["another", approved.model].map(model => [approved.provider, model, approved.adapter, approved.origin, "", false]);
  assert.equal(pin, createHash("sha256").update(JSON.stringify(previousShape)).digest("hex"));
  assert.equal(bindProviderRoutePolicy(JSON.stringify([{ ...approved, model: "another" }, approved]), pin), pin);
  assert.throws(() => bindProviderRoutePolicy(undefined, pin), { errorType: "provider_route_policy_changed" });
  assert.throws(() => bindProviderRoutePolicy(JSON.stringify([approved]), pin), { errorType: "provider_route_policy_changed" });
  assert.throws(() => bindProviderRoutePolicy(JSON.stringify([approved, { ...approved, model: "another", automaticFallback: true }]), pin),
    { errorType: "provider_route_policy_changed" });
});
