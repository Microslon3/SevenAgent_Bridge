import assert from "node:assert/strict";
import { test } from "node:test";
import { ROUTE_ADAPTER, attestProviderRoute, bindProviderRoutePolicy, parseProviderRoutes, startProviderRouteGateway } from "../lib/provider-route.js";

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
  await assert.rejects(startProviderRouteGateway(route, () => ""), { errorType: "provider_route_credential_missing" });
});


test("queued jobs refuse a missing or changed worker route policy", () => {
  const initial = JSON.stringify([approved, { ...approved, model: "another" }]);
  const pin = bindProviderRoutePolicy(initial);
  assert.match(pin, /^[a-f0-9]{64}$/);
  assert.equal(bindProviderRoutePolicy(JSON.stringify([{ ...approved, model: "another" }, approved]), pin), pin);
  assert.throws(() => bindProviderRoutePolicy(undefined, pin), { errorType: "provider_route_policy_changed" });
  assert.throws(() => bindProviderRoutePolicy(JSON.stringify([approved]), pin), { errorType: "provider_route_policy_changed" });
});
