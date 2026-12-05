// Parity between the JavaScript provider route policy and the native bridge core.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ROUTE_ADAPTER,
  ROUTE_PROVIDER_ID,
  attestProviderRoute,
  attestProviderRouteAsync,
  bindProviderRoutePolicy,
  parseProviderRoutes,
  selectApprovedProviderRoute,
  verifyProviderRouteWorkerConfig,
  verifyProviderRouteWorkerConfigAsync,
} from "../lib/provider-route.js";

const suffix = process.platform === "win32" ? ".exe" : "";
const rustCore = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + suffix, import.meta.url));

const approved = (provider, model = "review", origin = `https://${provider}.example`, extra = {}) => ({
  provider, model, adapter: ROUTE_ADAPTER, origin, ...extra,
});

const request = value => {
  const result = spawnSync(rustCore, ["--provider-route-v1"], {
    input: JSON.stringify(value), encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};

const js = (operation, input) => {
  try {
    return { ok: true, value: operation(input) };
  } catch (error) {
    return { ok: false, errorType: error.errorType };
  }
};

const normalize = value => JSON.parse(JSON.stringify(value));
const parseJs = raw => js(value => parseProviderRoutes(value), raw);
const parseNative = raw => request({ operation: "parse", raw });
const compareParse = (raw, label) => {
  const expected = parseJs(raw);
  const actual = parseNative(raw);
  if (expected.ok) {
    assert.equal(actual.ok, true, label);
    assert.deepEqual(actual.routes, expected.value, label);
  } else {
    assert.equal(actual.ok, false, label);
    assert.equal(actual.errorType, expected.errorType, label);
  }
};

const pinnedConfig = (route, { origin = route.origin, basePath = "/v1/", model = {} } = {}) => ({
  provider: {
    [route.provider]: {
      npm: ROUTE_ADAPTER,
      options: { baseURL: `${origin}${basePath}` },
      models: { [route.model]: { name: "Fixture", ...model } },
    },
  },
});

const gateway = { baseURL: "http://127.0.0.1:49152/v1", token: "fixture-local-auth" };
const worker = route => ({
  model: `${ROUTE_PROVIDER_ID}/${route.model}`,
  small_model: `${ROUTE_PROVIDER_ID}/${route.model}`,
  plugin: [],
  mcp: {},
  enabled_providers: [ROUTE_PROVIDER_ID],
  provider: {
    [ROUTE_PROVIDER_ID]: {
      npm: ROUTE_ADAPTER,
      models: { [route.model]: { name: route.model } },
      options: { baseURL: gateway.baseURL, apiKey: gateway.token },
    },
  },
});

test("native and JavaScript parse decisions agree across a fixed policy corpus", () => {
  const demo = approved("demo");
  const corpus = [
    JSON.stringify([demo]),
    JSON.stringify([{ ...demo, origin: "https://PROVIDER.example:443/" }]),
    JSON.stringify([{ ...demo, origin: "https://provider.example:8443/" }]),
    JSON.stringify([{ ...demo, origin: "https://[::1]:8443/" }]),
    JSON.stringify([{ ...demo, origin: "https://münich.example/" }]),
    JSON.stringify([{ ...demo, model: "review/v1" }]),
    JSON.stringify([{ ...demo, apiKeyEnv: "PROVIDER_TOKEN", apiKeyProfile: "profile-a", automaticFallback: true, outputTokenLimitField: "max_tokens" }]),
    JSON.stringify(Array.from({ length: 32 }, (_, index) => approved(`p${String(index).padStart(2, "0")}`))),
    "",
    "[]",
    "null",
    "false",
    "{",
    JSON.stringify([demo, demo]),
    JSON.stringify([{ ...demo, provider: ROUTE_PROVIDER_ID }]),
    JSON.stringify([{ ...demo, provider: "-demo" }]),
    JSON.stringify([{ ...demo, model: "-review" }]),
    JSON.stringify([{ ...demo, model: "re view" }]),
    JSON.stringify([{ ...demo, adapter: "other" }]),
    JSON.stringify([{ ...demo, origin: "http://provider.example" }]),
    JSON.stringify([{ ...demo, origin: "https://name:secret@provider.example" }]),
    JSON.stringify([{ ...demo, origin: "https://provider.example/v1" }]),
    JSON.stringify([{ ...demo, origin: "https://provider.example?token=hidden" }]),
    JSON.stringify([{ ...demo, origin: "https://provider.example#fragment" }]),
    JSON.stringify([{ ...demo, origin: "https://provider.example\\evil.test" }]),
    JSON.stringify([{ ...demo, origin: "https://provider.example/%2e%2e/" }]),
    JSON.stringify([{ ...demo, apiKeyProfile: "profile-a" }]),
    JSON.stringify([{ ...demo, apiKeyEnv: "lowercase" }]),
    JSON.stringify([{ ...demo, automaticFallback: "yes" }]),
    JSON.stringify([{ ...demo, outputTokenLimitField: "other" }]),
    JSON.stringify([{ ...demo, extra: true }]),
    JSON.stringify([{ ...demo, provider: 1 }]),
    JSON.stringify([{ ...demo, automaticFallback: null }]),
    JSON.stringify(Array.from({ length: 33 }, (_, index) => approved(`p${index}`))),
  ];
  corpus.forEach((raw, index) => compareParse(raw, `policy ${index}`));
});

test("native and JavaScript fingerprints agree over the same policy", () => {
  const routes = [
    approved("z", "last", "https://z.example"),
    approved("a", "first", "https://a.example", { apiKeyEnv: "A_TOKEN" }),
    approved("m", "middle", "https://m.example", { automaticFallback: true, apiKeyEnv: "M_TOKEN", apiKeyProfile: "profile-m" }),
  ];
  const raw = JSON.stringify(routes);
  const expected = bindProviderRoutePolicy(raw);
  assert.deepEqual(request({ operation: "bind", raw }), { ok: true, fingerprint: expected });
  assert.deepEqual(request({ operation: "bind" }), { ok: true, fingerprint: "" });
  assert.deepEqual(request({ operation: "bind", raw: JSON.stringify(routes.reverse()) }), { ok: true, fingerprint: expected });
  assert.throws(() => bindProviderRoutePolicy(JSON.stringify([approved("a", "other")]), expected), { errorType: "provider_route_policy_changed" });
  assert.equal(request({ operation: "bind", raw: JSON.stringify([approved("a", "other")]), expected }).errorType, "provider_route_policy_changed");
  assert.equal(request({ operation: "bind", expected: "missing" }).errorType, "provider_route_policy_changed");
});

test("native and JavaScript selection and attestation agree", () => {
  const routes = [approved("primary"), approved("fallback", "review", "https://fallback.example", { automaticFallback: true })];
  const metadata = { provider: "primary", model: "review" };
  assert.deepEqual(request({ operation: "select", routes, metadata }), {
    ok: true, route: normalize(selectApprovedProviderRoute(routes, metadata, null)),
  });
  assert.equal(request({ operation: "select", routes: [approved("a"), approved("b")], metadata: { provider: "a", model: "review" } }).errorType, "provider_route_ambiguous");
  assert.equal(request({ operation: "select", routes, metadata, modelRequirement: { provider: "primary", model: "other" } }).errorType, "provider_route_model_rejected");

  const configs = [
    pinnedConfig(routes[0]),
    pinnedConfig(routes[0], { origin: "https://substitute.example" }),
    pinnedConfig(routes[0], { origin: "https://primary.example:444" }),
    pinnedConfig(routes[0], { basePath: "/v1?secret=yes" }),
    pinnedConfig(routes[0], { model: { id: "other" } }),
    pinnedConfig(routes[0], { model: { provider: { api: "https://substitute.example" } } }),
    pinnedConfig(routes[0], { model: { provider: { npm: "other" } } }),
    { ...pinnedConfig(routes[0]), disabled_providers: ["primary"] },
    { ...pinnedConfig(routes[0]), enabled_providers: ["another"] },
    { provider: {} },
  ];
  for (const [index, config] of configs.entries()) {
    const expected = js(([routes, metadata, config]) => attestProviderRoute(routes, metadata, null, config), [routes, metadata, config]);
    const actual = request({ operation: "attest", routes, metadata, config });
    if (expected.ok) {
      assert.equal(actual.ok, true, `config ${index}`);
      assert.deepEqual(actual.route, normalize(expected.value), `config ${index}`);
    } else {
      assert.equal(actual.ok, false, `config ${index}`);
      assert.equal(actual.errorType, expected.errorType, `config ${index}`);
    }
  }
});

test("native and JavaScript worker verification agree and reject every shape change", () => {
  const route = approved("demo");
  const base = worker(route);
  const expected = verifyProviderRouteWorkerConfig(base, route, gateway);
  assert.equal(expected, true);
  assert.deepEqual(request({ operation: "verify", config: base, route, gateway }), { ok: true, verified: true });
  const changes = [
    value => { value.model = "example/other"; },
    value => { value.small_model = "example/other"; },
    value => { value.enabled_providers.push("another"); },
    value => { value.disabled_providers = [ROUTE_PROVIDER_ID]; },
    value => { value.disabled_providers = true; },
    value => { value.plugin.push("fixture-plugin"); },
    value => { value.mcp = null; },
    value => { value.mcp.fixture = { enabled: true }; },
    value => { value.provider[ROUTE_PROVIDER_ID].options.baseURL += "/changed"; },
    value => { value.provider[ROUTE_PROVIDER_ID].options.apiKey = "other"; },
    value => { value.provider[ROUTE_PROVIDER_ID].options.headers = { authorization: "fixture" }; },
    value => { value.provider[ROUTE_PROVIDER_ID].npm = "another-adapter"; },
    value => { value.provider[ROUTE_PROVIDER_ID].models.review.id = "another-model"; },
    value => { value.provider[ROUTE_PROVIDER_ID].models.review.provider = { api: "https://unapproved.example" }; },
  ];
  changes.forEach((change, index) => {
    const changed = structuredClone(base);
    change(changed);
    assert.equal(verifyProviderRouteWorkerConfig(changed, route, gateway), false, `javascript change ${index}`);
    assert.deepEqual(request({ operation: "verify", config: changed, route, gateway }), { ok: true, verified: false }, `native change ${index}`);
  });
});

test("native Responses policy binds the path and rejects either kind of address substitution", async () => {
  const entry = { ...approved("demo"), adapter: "@ai-sdk/openai", basePath: "/zen/v1" };
  const raw = JSON.stringify([entry]);
  const expected = bindProviderRoutePolicy(raw);
  assert.equal(request({ operation: "bind", raw }).fingerprint, expected);
  const config = pinnedConfig(entry, { basePath: "/zen/v1/" });
  config.provider.demo.npm = entry.adapter;
  const runNativeCore = async (operation, input) => {
    assert.equal(operation, "--provider-route-v2");
    const result = spawnSync(rustCore, [operation], { input, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const metadata = { provider: "demo", model: entry.model };
  const attested = await attestProviderRouteAsync({ routes: [entry], metadata, config }, { runNativeCore });
  assert.equal(attested.endpoint.href, entry.origin + "/zen/v1/responses");
  for (const baseURL of [entry.origin + "/alternate", "https://different.example/zen/v1"]) {
    config.provider.demo.options.baseURL = baseURL;
    await assert.rejects(attestProviderRouteAsync({ routes: [entry], metadata, config }, { runNativeCore }),
      { errorType: "provider_route_origin_rejected" });
  }
});

test("a deterministic seeded corpus keeps parse and attestation in lockstep", () => {
  let state = 0x9e3779b9;
  const next = () => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return state >>> 0;
  };
  const providers = ["a", "b", "demo", "provider-01", "z9", "vendor"];
  const models = ["review", "review/v1", "m1", "model.latest", "x:y"];
  const origins = ["https://a.example", "https://B.example:443/", "https://provider-01.example:8443/", "https://[::1]/", "https://münich.example/"];
  for (let seed = 0; seed < 120; seed += 1) {
    const count = 1 + (next() % 6);
    const routes = [];
    const seen = new Set();
    for (let index = 0; index < count; index += 1) {
      const provider = providers[next() % providers.length];
      const model = models[next() % models.length];
      const key = `${provider}/${model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      routes.push(approved(provider, model, origins[next() % origins.length], {
        ...(next() % 3 === 0 ? { apiKeyEnv: `TOKEN_${index}` } : {}),
        ...(next() % 5 === 0 ? { automaticFallback: true } : {}),
        ...(next() % 7 === 0 ? { outputTokenLimitField: next() % 2 ? "max_tokens" : "max_completion_tokens" } : {}),
      }));
    }
    if (next() % 11 === 0) routes[0].origin = "http://unapproved.example";
    if (next() % 13 === 0) routes[0].extra = true;
    const raw = JSON.stringify(routes);
    compareParse(raw, `seed ${seed}`);
    // Attestation consumes already-admitted routes; an unknown-field policy is refused
    // by parse and has no admitted route set to compare.
    if (!parseJs(raw).ok) continue;
    const config = pinnedConfig(routes[0]);
    const expected = js(([routes, config]) => attestProviderRoute(routes, { provider: routes[0].provider, model: routes[0].model }, null, config), [routes, config]);
    const actual = request({ operation: "attest", routes, metadata: { provider: routes[0].provider, model: routes[0].model }, config });
    assert.equal(actual.ok, expected.ok, `seed ${seed} attest`);
    if (expected.ok) assert.deepEqual(actual.route, normalize(expected.value), `seed ${seed} attest`);
    else assert.equal(actual.errorType, expected.errorType, `seed ${seed} attest`);
  }
});

test("async adapters use the native decision and fall back only when the core is unavailable", async () => {
  const route = approved("demo");
  const runNativeCore = async (operation, input) => {
    assert.equal(operation, "--provider-route-v1");
    return request(JSON.parse(input));
  };
  const native = await attestProviderRouteAsync({ routes: [route], metadata: { provider: "demo", model: "review" }, config: pinnedConfig(route) }, { runNativeCore });
  assert.equal(native.endpoint.href, "https://demo.example/v1/chat/completions");
  assert.equal(await verifyProviderRouteWorkerConfigAsync(worker(route), native, gateway, { runNativeCore }), true);
  const fallback = await attestProviderRouteAsync({ routes: [route], metadata: { provider: "demo", model: "review" }, config: pinnedConfig(route) }, { runNativeCore: async () => null });
  assert.equal(fallback.endpoint.href, "https://demo.example/v1/chat/completions");
  await assert.rejects(attestProviderRouteAsync({ routes: [route], metadata: { provider: "demo", model: "review" }, config: pinnedConfig(route, { origin: "https://other.example" }) }, { runNativeCore }),
    { errorType: "provider_route_origin_rejected" });
});
