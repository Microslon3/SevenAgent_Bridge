import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { OPENCODE_PROFILE_ID } from "./opencode-profiles.js";

export const ROUTE_ADAPTER = "@ai-sdk/openai-compatible";
export const ROUTE_PROVIDER_ID = "bridge-verified-route";
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,299}$/;
const MODEL = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,299}$/;

function failure(code, message) {
  return Object.assign(new Error(message), { errorType: code });
}

function httpsUrl(value, errorType) {
  let url;
  try {
    if (typeof value !== "string" || /[\s\\?#]/.test(value)) throw new Error();
    url = new URL(value);
  } catch {
    throw failure(errorType, "The provider address must be an explicit HTTPS URL.");
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw failure(errorType, "The provider address must use HTTPS without embedded credentials.");
  }
  return url;
}

export function parseProviderRoutes(raw) {
  let entries;
  try { entries = JSON.parse(raw); } catch { /* Invalid policy is refused below. */ }
  if (!Array.isArray(entries) || !entries.length || entries.length > 32) {
    throw failure("provider_route_policy_invalid", "CODEX_OPENCODE_PROVIDER_ROUTES must contain a nonempty JSON array of approved routes.");
  }
  const seen = new Set();
  return entries.map(entry => {
    if (!entry || !Object.keys(entry).every(key => ["provider", "model", "adapter", "origin", "apiKeyEnv", "apiKeyProfile", "automaticFallback", "outputTokenLimitField"].includes(key))
      || typeof entry.provider !== "string" || !IDENTIFIER.test(entry.provider) || entry.provider === ROUTE_PROVIDER_ID
      || typeof entry.model !== "string" || !MODEL.test(entry.model) || entry.adapter !== ROUTE_ADAPTER
      || (entry.automaticFallback !== undefined && typeof entry.automaticFallback !== "boolean")
      || (entry.outputTokenLimitField !== undefined && !["max_tokens", "max_completion_tokens"].includes(entry.outputTokenLimitField))
      || (entry.apiKeyProfile !== undefined && (!entry.apiKeyEnv || typeof entry.apiKeyProfile !== "string"
        || !OPENCODE_PROFILE_ID.test(entry.apiKeyProfile)))
      || (entry.apiKeyEnv !== undefined && (typeof entry.apiKeyEnv !== "string"
        || !/^[A-Z_][A-Z0-9_]{2,127}$/.test(entry.apiKeyEnv)))) {
      throw failure("provider_route_policy_invalid", "Each approved route requires an exact provider, model, supported adapter and HTTPS origin.");
    }
    const key = JSON.stringify([entry.provider, entry.model]);
    const url = httpsUrl(entry.origin, "provider_route_policy_invalid");
    if (url.pathname !== "/" || seen.has(key)) {
      throw failure("provider_route_policy_invalid", "Each provider/model needs a single HTTPS origin without a path.");
    }
    seen.add(key);
    return { ...entry, origin: url.origin };
  });
}

export function bindProviderRoutePolicy(raw, expected = "") {
  const routes = raw === undefined ? [] : parseProviderRoutes(raw);
  const fields = routes.map(route => [route.provider, route.model, route.adapter, route.origin, route.apiKeyEnv || "",
    route.automaticFallback === true, ...(route.apiKeyProfile ? [route.apiKeyProfile] : []),
    ...(route.outputTokenLimitField ? [{ outputTokenLimitField: route.outputTokenLimitField }] : [])]);
  fields.sort((left, right) => left[0].localeCompare(right[0]) || left[1].localeCompare(right[1]));
  const fingerprint = fields.length ? createHash("sha256").update(JSON.stringify(fields)).digest("hex") : "";
  if (expected && fingerprint !== expected) {
    throw failure("provider_route_policy_changed", "Queue worker route policy differs from the policy bound when the job was queued.");
  }
  return fingerprint;
}

export function selectApprovedProviderRoute(routes, metadata, modelRequirement) {
  const explicit = Boolean(modelRequirement?.provider && modelRequirement?.model);
  const candidates = explicit ? routes : routes.filter(route => !route.automaticFallback);
  if (!explicit && candidates.length !== 1) {
    throw failure("provider_route_ambiguous", "Select an exact scopeContract.modelRequirement when there is no unique primary provider route.");
  }
  if (modelRequirement && (modelRequirement.provider !== metadata?.provider || modelRequirement.model !== metadata?.model
    || (modelRequirement.variant !== undefined && String(metadata?.variant || "") !== modelRequirement.variant))) {
    throw failure("provider_route_model_rejected", "The effective provider, model or variant does not match the requested route.");
  }
  const route = candidates.find(entry => entry.provider === metadata?.provider && entry.model === metadata?.model);
  if (!route) throw failure("provider_route_model_rejected", "The effective provider/model has no approved route.");
  return route;
}

export function attestProviderRoute(routes, metadata, modelRequirement, config) {
  const route = selectApprovedProviderRoute(routes, metadata, modelRequirement);
  const providers = config?.provider;
  const provider = providers && Object.hasOwn(providers, route.provider) ? providers[route.provider] : null;
  if (config?.disabled_providers?.includes(route.provider) || (config?.enabled_providers && !config.enabled_providers.includes(route.provider))) {
    throw failure("provider_route_adapter_rejected", "The approved provider is disabled in the effective configuration.");
  }
  const models = provider?.models;
  const model = models && Object.hasOwn(models, route.model) ? models[route.model] : null;
  if (!model || (model.provider?.npm ?? provider.npm) !== route.adapter
    || (model.id !== undefined && model.id !== route.model) || model.provider?.api !== undefined) {
    throw failure("provider_route_adapter_rejected", "The effective adapter and model must match the approved OpenAI-compatible Chat Completions route.");
  }
  const base = httpsUrl(provider.options?.baseURL, "provider_route_origin_rejected");
  if (base.origin !== route.origin) {
    throw failure("provider_route_origin_rejected", "The effective HTTPS origin differs from the approved route.");
  }
  base.pathname = base.pathname.replace(/\/+$/, "") + "/chat/completions";
  return { ...route, endpoint: base, limit: model.limit };
}

export function verifyProviderRouteWorkerConfig(config, route, gateway) {
  const workerModel = `${ROUTE_PROVIDER_ID}/${route.model}`;
  const providers = config?.provider;
  const provider = providers?.[ROUTE_PROVIDER_ID];
  const options = provider?.options;
  const model = provider?.models?.[route.model];
  const disabled = config?.disabled_providers === undefined ? [] : config.disabled_providers;
  return config?.model === workerModel && config.small_model === workerModel
    && Array.isArray(config.enabled_providers) && config.enabled_providers.length === 1
    && config.enabled_providers[0] === ROUTE_PROVIDER_ID && Array.isArray(disabled) && !disabled.includes(ROUTE_PROVIDER_ID)
    && Array.isArray(config.plugin) && config.plugin.length === 0
    && Boolean(config.mcp) && typeof config.mcp === "object" && !Array.isArray(config.mcp) && Object.keys(config.mcp).length === 0
    && provider?.npm === route.adapter && Object.keys(providers).length === 1
    && options?.baseURL === gateway.baseURL && options.apiKey === gateway.token && Object.keys(options).length === 2
    && Boolean(model) && Object.keys(provider.models).length === 1
    && (model.id === undefined || model.id === route.model) && model.provider === undefined;
}

function nativeRouteShape(route) {
  return {
    provider: route.provider,
    model: route.model,
    adapter: route.adapter,
    origin: route.origin,
    ...(route.apiKeyEnv !== undefined ? { apiKeyEnv: route.apiKeyEnv } : {}),
    ...(route.apiKeyProfile !== undefined ? { apiKeyProfile: route.apiKeyProfile } : {}),
    ...(route.automaticFallback !== undefined ? { automaticFallback: route.automaticFallback } : {}),
    ...(route.outputTokenLimitField !== undefined ? { outputTokenLimitField: route.outputTokenLimitField } : {}),
  };
}

function nativeRouteError(outcome) {
  return Object.assign(new Error(String(outcome?.error || "The native provider route policy refused the request.")),
    { errorType: String(outcome?.errorType || "provider_route_policy_invalid") });
}

async function runNativeRoute(runNativeCore, request) {
  if (typeof runNativeCore !== "function") return undefined;
  const outcome = await runNativeCore("--provider-route-v1", JSON.stringify(request));
  if (outcome === null || outcome === undefined) return undefined;
  if (!outcome || typeof outcome !== "object" || typeof outcome.ok !== "boolean") return undefined;
  if (!outcome.ok) throw nativeRouteError(outcome);
  return outcome;
}

// The authoritative runtime gate. A rejection from the native policy is final; only an
// unavailable core falls back to the JavaScript implementation above.
export async function attestProviderRouteAsync({ routes, metadata, modelRequirement = null, config },
  { runNativeCore = null } = {}) {
  const outcome = await runNativeRoute(runNativeCore, { operation: "attest", routes, metadata, modelRequirement, config });
  if (outcome?.ok === true && outcome.route && typeof outcome.route.endpoint === "string") {
    try { return { ...outcome.route, endpoint: new URL(outcome.route.endpoint) }; }
    catch { /* A malformed native endpoint falls back to the compatibility path. */ }
  }
  return attestProviderRoute(routes, metadata, modelRequirement, config);
}

export async function verifyProviderRouteWorkerConfigAsync(config, route, gateway, { runNativeCore = null } = {}) {
  const outcome = await runNativeRoute(runNativeCore, {
    operation: "verify", config, route: nativeRouteShape(route), gateway,
  });
  if (outcome?.ok === true && typeof outcome.verified === "boolean") return outcome.verified;
  return verifyProviderRouteWorkerConfig(config, route, gateway);
}

function rejectResponse(res) {
  res.writeHead(403, { "content-type": "application/json" });
  res.end('{"error":{"message":"Bridge provider route rejected the request.","type":"provider_route_rejected"}}');
}

export async function startProviderRouteGateway(route, {
  readEnv = name => process.env[name], request = httpsRequest, profileId = "", requireSelectedAccount = false,
} = {}) {
  if (requireSelectedAccount && !route.apiKeyEnv) {
    throw failure("sanitized_auth_missing", "The sanitized provider route requires an explicitly selected bearer credential.");
  }
  if ((requireSelectedAccount || route.apiKeyProfile) && (route.apiKeyProfile || "") !== profileId) {
    throw failure(requireSelectedAccount ? "sanitized_auth_profile_mismatch" : "provider_route_credential_profile_mismatch",
      "The approved provider credential is not bound to the selected OpenCode profile.");
  }
  const credential = route.apiKeyEnv ? readEnv(route.apiKeyEnv) : "";
  if (route.apiKeyEnv && (typeof credential !== "string" || !credential.trim() || /[^\x21-\x7e]/.test(credential))) {
    throw failure("provider_route_credential_missing", "The approved provider route credential is missing or invalid.");
  }
  const token = randomBytes(32).toString("hex");
  let blocked = "";
  let sent = 0;
  let accepted = 0;
  let usageLimit = null;
  const active = new Set();
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer " + token) return rejectResponse(res);
    if (blocked || req.method !== "POST" || req.url !== "/v1/chat/completions") {
      blocked ||= "provider_route_request_rejected";
      return rejectResponse(res);
    }
    let payload;
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_REQUEST_BYTES) {
          blocked = "provider_route_request_rejected";
          return rejectResponse(res);
        }
        chunks.push(chunk);
      }
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!parsed || parsed.model !== route.model || !Array.isArray(parsed.messages)) throw new Error();
      if (usageLimit) {
        const decision = usageLimit();
        if (!decision.ok) return rejectResponse(res);
        const limitField = route.outputTokenLimitField || ["max_tokens", "max_completion_tokens"].find(field => Number.isSafeInteger(parsed[field]) && parsed[field] > 0);
        if (limitField && decision.outputLimit !== undefined) {
          const current = parsed[limitField];
          parsed[limitField] = Number.isSafeInteger(current) && current > 0 ? Math.min(current, decision.outputLimit) : decision.outputLimit;
        }
      }
      payload = JSON.stringify(parsed);
    } catch {
      blocked ||= "provider_route_request_rejected";
      if (!res.destroyed) rejectResponse(res);
      return;
    }
    if (blocked || res.destroyed) return rejectResponse(res);

    const upstream = request(route.endpoint, {
      method: "POST",
      agent: false,
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
        ...(credential ? { authorization: "Bearer " + credential } : {}),
      },
    }, reply => {
      const status = reply.statusCode || 502;
      if (status >= 300 && status < 400) {
        blocked = "provider_route_redirect_blocked";
        reply.destroy();
        return rejectResponse(res);
      }
      if (status >= 200 && status < 300) accepted += 1;
      res.writeHead(status, { "content-type": reply.headers["content-type"] || "application/json" });
      reply.on("error", () => res.destroy());
      reply.pipe(res);
    });
    active.add(upstream);
    upstream.once("close", () => active.delete(upstream));
    upstream.once("error", () => {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else {
        res.writeHead(502, { "content-type": "application/json" });
        res.end('{"error":{"message":"Bridge could not establish the approved HTTPS connection."}}');
      }
    });
    upstream.setTimeout(60_000, () => upstream.destroy());
    res.once("close", () => { if (!res.writableFinished) upstream.destroy(); });
    sent += 1;
    upstream.end(payload);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    baseURL: "http://127.0.0.1:" + server.address().port + "/v1",
    token,
    setUsageLimit(limit) { usageLimit = limit; },
    evidence: () => ({ provider: route.provider, model: route.model, adapter: route.adapter, origin: route.origin, sent, accepted, blocked }),
    async close() {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      for (const upstream of active) upstream.destroy();
      await closed;
    },
  };
}
