// Deterministic provider-route fixture shared by the JavaScript and Rust baselines.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const adapter = "@ai-sdk/openai-compatible";
const routeId = "provider-00";
const modelId = "review-v1";
const origin = "https://provider-00.example";
const routes = Array.from({ length: 32 }, (_, index) => {
  const suffix = String(index).padStart(2, "0");
  return {
    provider: `provider-${suffix}`,
    model: index % 4 === 0 ? `review-${suffix}` : modelId,
    adapter,
    origin: `https://provider-${suffix}.example`,
    ...(index % 2 === 0 ? { apiKeyEnv: `PROVIDER_${suffix}_KEY` } : {}),
    ...(index % 6 === 0 ? { apiKeyProfile: `profile-${suffix}` } : {}),
    ...(index > 0 ? { automaticFallback: true } : {}),
    ...(index === 0 ? { outputTokenLimitField: "max_tokens" } : {}),
  };
});
const model = routes[0].model;
const config = {
  provider: {
    [routeId]: {
      npm: adapter,
      options: { baseURL: `${origin}/v1/` },
      models: { [model]: { name: "Fixture review", limit: { context: 128_000, output: 8_192 } } },
    },
  },
};
const gateway = { baseURL: "http://127.0.0.1:49152/v1", token: "fixture-local-auth" };
const worker = {
  model: `bridge-verified-route/${model}`,
  small_model: `bridge-verified-route/${model}`,
  plugin: [],
  mcp: {},
  enabled_providers: ["bridge-verified-route"],
  provider: {
    "bridge-verified-route": {
      npm: adapter,
      models: { [model]: { name: model } },
      options: { baseURL: gateway.baseURL, apiKey: gateway.token },
    },
  },
};
const fixture = { routes, metadata: { provider: routeId, model }, config, gateway, worker };
writeFileSync(fileURLToPath(new URL("./bench-policy.json", import.meta.url)), JSON.stringify(fixture, null, 2));
console.log(`wrote ${routes.length} routes`);
