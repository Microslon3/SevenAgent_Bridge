// Translate V2's effective inventories into the bridge's existing attestation contract.
// Permission order is significant: V2 evaluates the last matching rule.
import { lstatSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { RESPONSES_ROUTE_ADAPTER, ROUTE_ADAPTER, ROUTE_PROVIDER_ID } from "./provider-route.js";

export const V2_SCOPED_VERSION = "2.2.2";
export const V2_GATEWAY_KEY_ENV = "BRIDGE_V2_GATEWAY_KEY";
const v2Adapters = {
  [ROUTE_ADAPTER]: "@opencode/ai/providers/openai-compatible",
  [RESPONSES_ROUTE_ADAPTER]: "@opencode/ai/providers/openai-compatible/responses",
};
const aliases = { shell: "bash", subagent: "task" };
const actions = ["edit", "task", "bash", "webfetch", "websearch", "external_directory", "skill"];
const knownActions = new Set([...actions, "read", "glob", "grep", "question", "todowrite", "todoread", "lsp", "doom_loop"]);
// OpenCode 2.2.2 exposes activity of these built-in registry components via plugin.list.
// Their upstream implementations register the respective tool in the active component.
const v2ReadToolPlugins = { read: "opencode.tool.read", glob: "opencode.tool.glob", grep: "opencode.tool.grep" };

export function v2InventoryOperationUrl(spec, id, directory) {
  const matches = Object.entries(spec?.paths || {}).filter(([, verbs]) => verbs.get?.operationId === id);
  if (matches.length !== 1) throw new Error(`Missing or duplicate OpenCode V2 operation ${id}.`);
  const [route, verbs] = matches[0];
  if (!route.startsWith("/") || route.startsWith("//")) throw new Error("Invalid OpenCode V2 inventory route.");
  const parameters = verbs.get.parameters || [];
  const location = parameters.find((item) => item.name === "location" && item.in === "query");
  const key = location?.style === "deepObject" ? "location[directory]"
    : parameters.some((item) => item.name === "directory" && item.in === "query") ? "directory" : "";
  if (!key) throw new Error("OpenCode V2 did not declare a supported inventory location query.");
  return `${route}?${new URLSearchParams({ [key]: directory })}`;
}

export function v2BuiltinToolInventory(response) {
  if (!Array.isArray(response?.data)) return null;
  const tools = {};
  for (const [tool, id] of Object.entries(v2ReadToolPlugins)) {
    const matches = response.data.filter(plugin => plugin?.id === id);
    if (matches.length > 1) return null;
    const [plugin] = matches;
    tools[tool] = plugin?.source?.type === "builtin" && plugin?.features?.server === true
      && plugin?.state?.status === "active";
  }
  return tools;
}

export function v2AgentMetadata(agent, builtinTools = null) {
  if (!agent || typeof agent.id !== "string" || !Array.isArray(agent.permissions)) {
    throw new Error("OpenCode V2 did not return effective agent permissions.");
  }
  const permission = [];
  const defaultIndex = agent.permissions.findLastIndex(rule => rule?.action === "*" && rule?.resource === "*");
  const defaultRule = agent.permissions[defaultIndex];
  if (defaultRule?.effect !== "deny") throw new Error("OpenCode V2 bridge roles must deny unknown tools by default.");
  for (const [index, rule] of agent.permissions.entries()) {
    if (!rule || typeof rule.action !== "string" || typeof rule.resource !== "string"
      || !["allow", "ask", "deny"].includes(rule.effect)) throw new Error("Invalid OpenCode V2 permission rule.");
    const names = rule.action === "*" ? knownActions : [aliases[rule.action] || rule.action];
    if (rule.action === "*" && rule.effect !== "deny" && index > defaultIndex) {
      throw new Error("OpenCode V2 wildcard grants cannot authorize unattested tools.");
    }
    // Unknown action globs could match a protected tool; do not discard their authority.
    if (rule.action !== "*" && /[*?]/.test(rule.action)) throw new Error("Unsupported OpenCode V2 permission action pattern.");
    if (rule.action !== "*" && rule.effect !== "deny" && !knownActions.has(aliases[rule.action] || rule.action)) {
      throw new Error(`Unattested OpenCode V2 tool permission: ${rule.action}`);
    }
    for (const name of names) permission.push({ permission: name, pattern: rule.resource, action: rule.effect });
  }
  const canEdit = (() => {
    const rules = permission.filter(rule => rule.permission === "edit");
    const wildcard = rules.findLastIndex(rule => rule.pattern === "*");
    return wildcard < 0 || rules[wildcard].action !== "deny" || rules.slice(wildcard + 1).some(rule => rule.action !== "deny");
  })();
  return {
    name: agent.id, mode: agent.mode,
    model: { providerID: agent.model?.providerID || "", modelID: agent.model?.id || "" },
    variant: agent.model?.variant || "", temperature: agent.request?.body?.temperature,
    prompt: agent.system || "", permission, tools: { edit: canEdit }, builtinTools, v2Permissions: agent.permissions,
  };
}

const configurationDocuments = sources => Array.isArray(sources)
  ? sources.filter(source => source?.type === "document").map(source => source.info) : [];

export function v2OperatorRouteConfig(sources, route) {
  const providers = configurationDocuments(sources).filter(doc => doc?.providers && Object.hasOwn(doc.providers, route.provider));
  const provider = providers.length === 1 ? providers[0].providers[route.provider] : null;
  const model = provider?.models && Object.hasOwn(provider.models, route.model) ? provider.models[route.model] : null;
  if (!model || provider.package !== v2Adapters[route.adapter] || provider.disabled === true || model.enabled === false
    || (model.modelID !== undefined && model.modelID !== route.model) || model.settings?.baseURL !== undefined) return null;
  // Only the route identity crosses into the existing native/JS HTTPS policy. Operator
  // credentials, request settings, and provider config never cross into the worker.
  return { provider: { [route.provider]: {
    npm: route.adapter, options: { baseURL: provider.settings?.baseURL }, models: { [route.model]: { name: route.model } },
  } } };
}

export function v2ScopedWorkerConfig({ agent, metadata, route, baseURL, files }) {
  const model = `${ROUTE_PROVIDER_ID}/${route.model}${metadata.variant ? `#${metadata.variant}` : ""}`;
  const providerModel = { name: route.model };
  // The isolated provider alias does not inherit DeepSeek Go's catalog variants.
  if (route.provider === "opencode-go" && route.model === "deepseek-v4.1-flash"
    && route.adapter === RESPONSES_ROUTE_ADAPTER && metadata.variant === "max") {
    providerModel.variants = [{ id: "max", body: { reasoning: { effort: "max" } } }];
  }
  return {
    model, plugins: [], mcp: {}, instructions: [], snapshots: false,
    policies: [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: ROUTE_PROVIDER_ID, effect: "allow" },
    ],
    providers: { [ROUTE_PROVIDER_ID]: {
      name: "Bridge approved provider", package: v2Adapters[route.adapter],
      env: [V2_GATEWAY_KEY_ENV], settings: { baseURL }, models: { [route.model]: providerModel },
    } },
    agents: { [agent]: {
      model, mode: metadata.mode,
      system: "Read only the files explicitly listed in the task, using the read tool. Report when another file must be added to scope.read.",
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        ...files.map(resource => ({ action: "read", resource, effect: "allow" })),
      ],
    } },
  };
}

export function verifyV2ScopedConfig(sources, expected, agent, metadata, configDir) {
  if (!Array.isArray(sources) || sources.some(source => source?.type !== "document"
    && (source?.type !== "directory" || typeof source.path !== "string" || path.relative(configDir, source.path) !== ""))) return false;
  const documents = configurationDocuments(sources);
  if (documents.length !== 1) return false;
  const model = { providerID: metadata.provider, model: metadata.model, ...(metadata.variant ? { variant: metadata.variant } : {}) };
  return isDeepStrictEqual(documents[0], {
    ...expected, model, agents: { [agent]: { ...expected.agents[agent], model } },
  });
}

export function verifyV2ScopedReader(raw, agent, metadata, files) {
  const rules = raw?.v2Permissions;
  if (!Array.isArray(rules) || !files.length || !raw?.builtinTools?.read || raw.name !== agent || raw.mode !== metadata.mode
    || raw.model?.providerID !== metadata.provider || raw.model?.modelID !== metadata.model
    || String(raw.variant || "") !== String(metadata.variant || "")) return false;
  const start = rules.findLastIndex(rule => rule.action === "*" && rule.resource === "*");
  if (rules[start]?.effect !== "deny") return false;
  const active = rules.slice(start + 1);
  const normalize = value => String(value).replaceAll("\\", "/");
  const allowed = new Set(files.map(normalize));
  const grants = active.filter(rule => rule.effect !== "deny");
  return grants.length === allowed.size && grants.every(rule => rule.action === "read" && rule.effect === "allow"
    && allowed.delete(normalize(rule.resource)));
}

export function v2BridgeCommand(args) {
  const standalone = (command) => [...command, "--standalone"];
  if (args[0] === "agent" && args[1] === "list") return { args: standalone(["debug", "agents"]), kind: "list" };
  if (args[0] === "debug" && args[1] === "agent") return { args: standalone(["debug", "agents"]), kind: "agent", agent: args[2] };
  if (args[0] === "debug" && args[1] === "skill") return { args: standalone(["api", "skill.list"]), kind: "skills" };
  if (args[0] === "debug" && args[1] === "config") return { args: standalone(args), kind: "config" };
  return { args, kind: "raw" };
}

export function v2BridgeOutput(command, stdout, { builtinToolsApproved = false } = {}) {
  if (command.kind === "raw" || command.kind === "config") return stdout;
  const inventory = JSON.parse(stdout);
  const parsed = command.kind === "skills" && inventory.skills ? { data: inventory.skills } : inventory.agents || inventory;
  if (command.kind === "skills") {
    if (!Array.isArray(parsed?.data)) throw new Error("OpenCode V2 skill inventory is invalid.");
    return JSON.stringify(parsed.data.map(skill => ({ name: skill.id, location:
      ["opencode", "report", "browser"].some(id => skill.id === id && skill.path === `/builtin/${id}.md`)
        ? "<built-in>" : skill.path })));
  }
  if (!Array.isArray(parsed)) throw new Error("OpenCode V2 agent inventory is invalid.");
  if (command.kind === "list") return parsed.map(agent => `${agent.id} (${agent.mode})`).join("\n");
  const matches = parsed.filter(agent => agent.id === command.agent);
  if (matches.length !== 1) throw new Error(`OpenCode V2 agent ${command.agent} is missing or duplicated.`);
  return JSON.stringify(v2AgentMetadata(matches[0], builtinToolsApproved ? inventory.builtinTools : null));
}

// V2 CLI omits assistant identity events. Read only this run's freshly projected
// assistant identities from V2's native DB, never credentials or another session.
// Missing/changed schemas supply no evidence; the existing strict model gate decides.
export function v2ModelEvents(stdout, env, startedAtMs, { isolated = false } = {}) {
  let sessionID = "";
  for (const line of String(stdout || "").split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      if (["step_start", "text", "tool_use"].includes(event.type) && /^ses_[A-Za-z0-9]{1,160}$/.test(event.sessionID)) {
        if (isolated && sessionID && sessionID !== event.sessionID) return "";
        sessionID = event.sessionID;
        if (!isolated) break;
      }
    } catch { /* Malformed stream remains invalid in the canonical parser. */ }
  }
  if (!sessionID || !env.XDG_DATA_HOME || env.OPENCODE_DB === ":memory:") return "";
  const file = path.resolve(env.XDG_DATA_HOME, "opencode", isolated ? "opencode.db" : env.OPENCODE_DB || "opencode.db");
  let db;
  try {
    const details = lstatSync(file);
    if (!details.isFile() || details.isSymbolicLink()) return "";
    db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare("SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' AND time_created >= ? ORDER BY seq")
      .all(sessionID, startedAtMs);
    const events = rows.map(row => {
      const message = JSON.parse(row.data);
      const model = message.model;
      if (!model || typeof model.providerID !== "string" || typeof model.id !== "string") return "";
      return JSON.stringify({type:"message.updated", properties:{info:{role:"assistant",sessionID,providerID:model.providerID,modelID:model.id}}});
    });
    return isolated && events.some(event => !event) ? "" : events.filter(Boolean).join("\n");
  } catch { return ""; }
  finally { db?.close(); }
}
