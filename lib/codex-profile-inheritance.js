// Build a disposable Codex configuration layer for one worker run. The selected CODEX_HOME keeps
// its own login; this layer brings over only the primary profile's enabled tools and plugins.

import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm, rmdir, copyFile } from "node:fs/promises";
import { parse, stringify } from "smol-toml";
import { CODEX_PROFILE_ID } from "./codex-profiles.js";

const KNOWN_BRIDGE_SERVER_ID = /^(?:bridge|agent[-_.]?mcp[-_.]?bridge|codex[-_.]?opencode[-_.]?mcp)$/i;
const SECRET_VALUE = /(?:\bsk-[A-Za-z0-9_-]{12,}\b|\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bAIza[0-9A-Za-z_-]{30,}\b|\bBearer\s+\S+)/i;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HTTP_HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const AUTH_REFERENCE = /(?:^|[-_])(?:auth(?:entication|orization)?|api[-_]?key|access[-_]?key|private[-_]?key|token|secret|password|passwd|cookie|credentials?|session|pat)(?:[-_]|$)/i;
const HTTP_TRANSPORTS = new Set(["http", "sse", "streamable-http", "streamable_http"]);
const HTTP_MCP_FIELDS = ["url", "auth", "bearer_token_env_var", "env_http_headers", "http_headers", "oauth", "oauth_resource"];
const STDIO_MCP_FIELDS = ["command", "args", "cwd", "env", "env_vars"];
const MCP_VERSION = /^\d{4}-\d{2}-\d{2}$/;
const API_VERSION = /^(?:v?\d{1,4}(?:\.\d{1,4}){0,2}|\d{4}-\d{2}-\d{2})$/i;
// A custom name can carry an opaque credential. Inherit literals only for these
// well-known settings with constrained values, and use environment references for others.
const SAFE_LITERAL_ENV = {
  NODE_ENV: /^(?:development|test|production)$/,
  LOG_LEVEL: /^(?:fatal|error|warn|warning|info|debug|trace|silent|off)$/i,
  DEBUG: /^(?:true|false|[01])$/i,
  NO_COLOR: /^[01]?$/,
  FORCE_COLOR: /^(?:true|false|[0-3])?$/i,
  PORT: /^\d{1,5}$/,
};
const SAFE_LITERAL_HTTP_HEADERS = {
  accept: /^(?:application\/(?:json|x-ndjson|\*)|text\/(?:event-stream|plain|\*)|\*\/\*)(?:[ \t]*;[ \t]*q=(?:0(?:\.\d{1,3})?|1(?:\.0{1,3})?))?$/i,
  "content-type": /^(?:application\/(?:json|x-ndjson)|text\/(?:event-stream|plain))(?:[ \t]*;[ \t]*charset=utf-8)?$/i,
  "mcp-protocol-version": MCP_VERSION,
  "user-agent": /^[\w.-]+\/\d+(?:\.\d+){0,3}$/,
};
const SAFE_MCP_QUERY_PARAMETERS = {
  version: API_VERSION,
  "api-version": API_VERSION,
  v: API_VERSION,
  mode: /^(?:read|write|read-only|readonly|read-write|rw|ro)$/i,
  format: /^(?:json|jsonrpc|sse|ndjson)$/i,
  transport: /^(?:http|sse|streamable[-_]http)$/i,
  limit: /^\d{1,9}$/,
  offset: /^\d{1,9}$/,
  page: /^\d{1,9}$/,
};
const CACHE_COMPONENT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SENSITIVE_PLUGIN_FILE = /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|id_(?:rsa|ed25519)|(?:auth|credentials?|secrets?|tokens?|passwords?)(?:\.(?:json|toml|ya?ml|txt|db))?|.*\.(?:pem|key))$/i;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date);
}

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]));
  return value;
}

function mergeTables(base = {}, overlay = {}) {
  return Object.fromEntries(Object.entries({ ...base, ...overlay }).map(([key, value]) => {
    if (Object.hasOwn(overlay, key) && Object.hasOwn(base, key) && isPlainObject(value) && isPlainObject(base[key])) {
      return [key, mergeTables(base[key], value)];
    }
    return [key, clone(value)];
  }));
}

function pluginParts(id) {
  const [plugin, marketplace, extra] = String(id).split("@");
  if (extra !== undefined || !CACHE_COMPONENT.test(plugin || "") || !CACHE_COMPONENT.test(marketplace || "")) return null;
  return { plugin, marketplace };
}

function within(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

async function ensureSafeDirectory(root, target) {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  if (!within(resolvedRoot, resolvedTarget)) throw new Error("worker profile cache path escaped its root");
  const relative = path.relative(resolvedRoot, resolvedTarget);
  let current = resolvedRoot;
  for (const segment of relative ? relative.split(path.sep) : []) {
    current = path.join(current, segment);
    try { await mkdir(current); } catch (error) { if (error?.code !== "EEXIST") throw error; }
    const details = await lstat(current);
    if (details.isSymbolicLink() || !details.isDirectory()) throw new Error("worker profile cache path is not a real directory");
  }
}

async function treeDigest(root) {
  const hash = createHash("sha256");
  const visit = async (directory, prefix = "") => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (SENSITIVE_PLUGIN_FILE.test(entry.name)) throw new Error("customization cache contains a credential-like file");
      const absolute = path.join(directory, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const details = await lstat(absolute);
      if (details.isSymbolicLink()) throw new Error("customization cache contains a symbolic link");
      if (details.isDirectory()) {
        hash.update(`directory\0${relative}\0`);
        await visit(absolute, relative);
      } else if (details.isFile()) {
        hash.update(`file\0${relative}\0`);
        hash.update(await readFile(absolute));
      } else {
        throw new Error("customization cache contains an unsupported file type");
      }
    }
  };
  await visit(root);
  return hash.digest("hex");
}

async function copyTree(source, destination, rootAlreadyCreated = false) {
  const details = await lstat(source);
  if (details.isSymbolicLink()) throw new Error("customization cache contains a symbolic link");
  if (details.isDirectory()) {
    if (!rootAlreadyCreated) await mkdir(destination);
    for (const name of await readdir(source)) await copyTree(path.join(source, name), path.join(destination, name));
    return;
  }
  if (!details.isFile() || SENSITIVE_PLUGIN_FILE.test(path.basename(source))) {
    throw new Error("customization cache contains a credential-like or unsupported file");
  }
  await copyFile(source, destination);
}

async function syncTree(source, destination, destinationRoot) {
  const sourceDigest = await treeDigest(source);
  const parent = path.dirname(destination);
  await ensureSafeDirectory(destinationRoot, parent);
  try {
    const details = await lstat(destination);
    if (details.isSymbolicLink() || !details.isDirectory()) return false;
    return await treeDigest(destination) === sourceDigest ? sourceDigest : false;
  } catch (error) {
    if (error?.code !== "ENOENT") return false;
  }

  const stage = `${destination}.bridge-stage-${randomBytes(8).toString("hex")}`;
  let stageCreated = false;
  try {
    await mkdir(stage);
    stageCreated = true;
    await copyTree(source, stage, true);
    if (await treeDigest(stage) !== sourceDigest) return false;
    try {
      await rename(stage, destination);
      return sourceDigest;
    } catch {
      try {
        const details = await lstat(destination);
        return !details.isSymbolicLink() && details.isDirectory() && await treeDigest(destination) === sourceDigest ? sourceDigest : false;
      } catch { return false; }
    }
  } finally {
    if (stageCreated) await rm(stage, { recursive: true, force: true });
  }
}

async function inheritCodexPluginCaches(config, sourceHome, workerHome) {
  const unavailablePlugins = [];
  const digests = [];
  for (const [id, plugin] of Object.entries(config.plugins || {})) {
    if (plugin?.enabled === false || /^(?:bridge|agent[-_.]?mcp[-_.]?bridge|codex[-_.]?opencode[-_.]?mcp)(?:@|$)/i.test(id)) continue;
    const parts = pluginParts(id);
    if (!parts) { unavailablePlugins.push(id); continue; }
    const source = path.join(sourceHome, "plugins", "cache", parts.marketplace, parts.plugin);
    const destination = path.join(workerHome, "plugins", "cache", parts.marketplace, parts.plugin);
    try {
      const details = await lstat(source);
      if (details.isSymbolicLink() || !details.isDirectory()) throw new Error("missing cache");
      const versions = await readdir(source);
      if (!versions.length) throw new Error("empty cache");
      for (const version of versions) {
        if (!CACHE_COMPONENT.test(version)) throw new Error("invalid cache version");
        const sourceVersion = path.join(source, version);
        const versionDetails = await lstat(sourceVersion);
        if (versionDetails.isSymbolicLink() || !versionDetails.isDirectory()) throw new Error("invalid cache entry");
        const digest = await syncTree(sourceVersion, path.join(destination, version), workerHome);
        if (!digest) throw new Error("cache mismatch");
        digests.push(`${id}@${version}:${digest}`);
      }
    } catch { unavailablePlugins.push(id); }
  }
  return { unavailablePlugins: [...new Set(unavailablePlugins)].sort(), digests: digests.sort() };
}

async function inheritCodexSkills(sourceHome, workerHome) {
  const source = path.join(sourceHome, "skills");
  const destination = path.join(workerHome, "skills");
  const unavailableSkills = [];
  const digests = [];
  let entries;
  try { entries = await readdir(source, { withFileTypes: true }); } catch (error) {
    if (error?.code === "ENOENT") return { unavailableSkills: [], digests };
    return { unavailableSkills: ["<skill-directory>"], digests };
  }
  for (const entry of entries) {
    if (!CACHE_COMPONENT.test(entry.name)) { unavailableSkills.push(entry.name); continue; }
    const sourceSkill = path.join(source, entry.name);
    const targetSkill = path.join(destination, entry.name);
    try {
      const details = await lstat(sourceSkill);
      const digest = details.isSymbolicLink() || !details.isDirectory()
        ? false
        : await syncTree(sourceSkill, targetSkill, workerHome);
      if (!digest) {
        unavailableSkills.push(entry.name);
      } else digests.push(`${entry.name}:${digest}`);
    } catch { unavailableSkills.push(entry.name); }
  }
  return { unavailableSkills: [...new Set(unavailableSkills)].sort(), digests: digests.sort() };
}

async function readCodexConfig(home) {
  const file = path.join(home, "config.toml");
  let source;
  try { source = await readFile(file, "utf8"); } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw new Error("The selected Codex profile configuration could not be read.");
  }
  if (!source.trim()) return {};
  try { return parse(source); } catch {
    throw new Error("The selected Codex profile configuration is not valid TOML.");
  }
}

function samePath(left, right) {
  return path.resolve(String(left || "")).toLowerCase() === path.resolve(String(right || "")).toLowerCase();
}

function isBridgeServer(id, server, bridgeServerPaths) {
  if (KNOWN_BRIDGE_SERVER_ID.test(id)) return true;
  const text = [server?.command, ...(Array.isArray(server?.args) ? server.args : []), server?.cwd, server?.url]
    .filter((value) => typeof value === "string").join("\n");
  if (/agent[-_.]?mcp[-_.]?bridge|codex[-_.]?opencode[-_.]?mcp/i.test(text)) return true;
  return bridgeServerPaths.some((bridgePath) => {
    const canonical = path.resolve(String(bridgePath || ""));
    return canonical.length > 1 && text.split(/[\r\n]+/).some((value) => {
      if (!path.isAbsolute(value)) return false;
      return samePath(value, canonical);
    });
  });
}

function environmentValue(env, name) {
  if (Object.hasOwn(env, name)) return env[name];
  if (process.platform !== "win32") return undefined;
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

function disabledMcpEntry(server) {
  const transport = typeof server.transport === "string" ? server.transport.toLowerCase() : undefined;
  const placeholder = Object.hasOwn(server, "url") || HTTP_TRANSPORTS.has(transport)
    ? { enabled: false, url: "http://127.0.0.1" }
    : { enabled: false, command: "node", args: [] };
  if (transport === "stdio" || HTTP_TRANSPORTS.has(transport)) placeholder.transport = transport;
  return placeholder;
}

function hasCredentialArgument(server) {
  const values = [server.command, server.cwd, ...(Array.isArray(server.args) ? server.args : [])];
  let credentialFlagFollows = false;
  for (const value of values) {
    if (typeof value !== "string") continue;
    if (SECRET_VALUE.test(value)) return true;
    if (/^--?(?:api[-_]?key|token|secret|password|authorization|credential)(?:=|$)/i.test(value)) {
      if (value.includes("=")) return true;
      credentialFlagFollows = true;
      continue;
    }
    if (credentialFlagFollows) return true;
  }
  return false;
}

function safeLiteral(rules, name, value) {
  return typeof value === "string" && !/[\r\n]/.test(value) && Object.hasOwn(rules, name) && rules[name].test(value);
}

function safeLiteralHeader(name, value) {
  const key = name.toLowerCase();
  if (typeof value !== "string" || /[\r\n]/.test(value) || SECRET_VALUE.test(value)) return false;
  return key === "accept"
    ? value.split(",").every((part) => safeLiteral(SAFE_LITERAL_HTTP_HEADERS, key, part.trim()))
    : safeLiteral(SAFE_LITERAL_HTTP_HEADERS, key, value);
}

function safeMcpUrl(value) {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value) || /[\x00-\x20\\#]/.test(value) || SECRET_VALUE.test(value)) return false;
  const url = URL.parse(value);
  if (!url || url.username || url.password) return false;
  try {
    if (SECRET_VALUE.test(decodeURIComponent(url.pathname))) return false;
  } catch { return false; }
  for (const [name, parameter] of url.searchParams) {
    if (!safeLiteral(SAFE_MCP_QUERY_PARAMETERS, name.toLowerCase(), parameter)) return false;
  }
  return true;
}

function envVarName(reference) {
  return typeof reference === "string" ? reference : reference?.name;
}

function safeEnvName(name) {
  return typeof name === "string" && name === name.trim() && ENV_NAME.test(name) && !SECRET_VALUE.test(name);
}

function safeEnvReference(reference) {
  if (!safeEnvName(envVarName(reference))) return false;
  if (typeof reference === "string") return true;
  return isPlainObject(reference) && Object.hasOwn(reference, "name") && Object.keys(reference).every((key) => key === "name" || key === "source")
    && (!Object.hasOwn(reference, "source") || ["local", "remote"].includes(reference.source));
}

function unsafeMap(server, field, isSafeEntry) {
  return Object.hasOwn(server, field) && (!isPlainObject(server[field])
    || Object.entries(server[field]).some(([key, value]) => !isSafeEntry(key, value)));
}

function hasUnsafeMcpSettings(server) {
  if (hasCredentialArgument(server) || Object.hasOwn(server, "bearer_token")) return true;
  // Header helpers execute a local command that may itself embed credential values.
  if (["http_headers_helper", "http_headers_helper_env_vars"].some((field) => Object.hasOwn(server, field))) return true;
  if (Object.hasOwn(server, "command") && (typeof server.command !== "string" || !server.command.trim()
    || HTTP_MCP_FIELDS.some((field) => Object.hasOwn(server, field)))) return true;
  if (Object.hasOwn(server, "url") && STDIO_MCP_FIELDS.some((field) => Object.hasOwn(server, field))) return true;
  if (Object.hasOwn(server, "auth") && !["oauth", "chatgpt", "ema_auth"].includes(server.auth)) return true;
  if (["url", "oauth_resource"].some((field) => Object.hasOwn(server, field) && !safeMcpUrl(server[field]))) return true;
  if (Object.hasOwn(server, "oauth") && (!isPlainObject(server.oauth) || Object.hasOwn(server.oauth, "client_secret")
    || ["callback_url", "authorization_server_issuer"].some((field) => Object.hasOwn(server.oauth, field) && !safeMcpUrl(server.oauth[field])))) return true;
  if (unsafeMap(server, "http_headers", safeLiteralHeader)) return true;
  if (unsafeMap(server, "env", (name, value) => safeEnvName(name) && (value === "" || safeLiteral(SAFE_LITERAL_ENV, name, value)))) return true;
  if (unsafeMap(server, "env_http_headers", (name, value) => name === name.trim() && HTTP_HEADER_NAME.test(name) && safeEnvName(value))) return true;
  if (Object.hasOwn(server, "bearer_token_env_var") && !safeEnvName(server.bearer_token_env_var)) return true;
  return Object.hasOwn(server, "env_vars") && (!Array.isArray(server.env_vars) || !server.env_vars.every(safeEnvReference));
}

function moveMatchingEnvToReferences(server, env, accountEnv) {
  if (!isPlainObject(server.env) || (Object.hasOwn(server, "env_vars") && !Array.isArray(server.env_vars))) return;
  const references = server.env_vars || [];
  for (const [name, value] of Object.entries(server.env)) {
    if (!safeEnvName(name) || typeof value !== "string" || !value || safeLiteral(SAFE_LITERAL_ENV, name, value)
      || environmentValue(env, name) !== value) continue;
    // The base config's extra_env still wins over an env_vars reference after merging.
    if (isPlainObject(accountEnv) && environmentValue(accountEnv, name) !== undefined) continue;
    const declared = references.find((entry) => envVarName(entry) === name);
    if (declared?.source === "remote") continue;
    if (!declared) references.push(name);
    // Codex applies literal env values after env_vars, so an empty placeholder would mask the value.
    delete server.env[name];
  }
  if (references.length) server.env_vars = references;
  if (Object.keys(server.env).length === 0) delete server.env;
}

function referencedEnvironmentNames(server) {
  const names = (server.env_vars || []).filter((entry) => entry?.source !== "remote").map(envVarName);
  if (server.bearer_token_env_var) names.push(server.bearer_token_env_var);
  names.push(...Object.values(server.env_http_headers || {}));
  return names;
}

function missingMcpAuthentication(server, env) {
  const present = (name) => {
    const value = environmentValue(env, name);
    return typeof value === "string" && Boolean(value.trim());
  };
  if (server.bearer_token_env_var && !present(server.bearer_token_env_var)) return true;
  for (const [header, name] of Object.entries(server.env_http_headers || {})) {
    if ((AUTH_REFERENCE.test(header) || AUTH_REFERENCE.test(name)) && !present(name)) return true;
  }
  for (const reference of server.env_vars || []) {
    const name = envVarName(reference);
    if (reference?.source === "remote" || !AUTH_REFERENCE.test(name)) continue;
    const literalOverride = environmentValue(server.env || {}, name);
    if (literalOverride !== undefined || !present(name)) return true;
  }
  return false;
}

function sanitizeMcpServers(input, { accountMcpServers, bridgeServerPaths, env, allowInlineEnvConversion, unavailableMcpServers }) {
  const output = new Map();
  const bridgeServerIds = [];
  const forwardedEnvironmentNames = new Set();
  for (const [id, original] of Object.entries(input || {})) {
    const accountServer = Object.hasOwn(accountMcpServers, id) ? accountMcpServers[id] : undefined;
    const validOriginal = isPlainObject(original);
    const server = validOriginal ? clone(original) : {};
    // The disabled overlay needs to match the lower layer transport if there is one.
    const placeholderSource = isPlainObject(accountServer) && (Object.hasOwn(accountServer, "command") || Object.hasOwn(accountServer, "url"))
      ? accountServer : server;
    if (allowInlineEnvConversion) moveMatchingEnvToReferences(server, env, accountServer?.env);
    // Codex recursively merges its base and profile tables. An omitted literal can
    // survive from the base layer, including an override of a generated env reference.
    const effectiveServer = isPlainObject(accountServer) ? mergeTables(accountServer, server) : server;
    if (isBridgeServer(id, server, bridgeServerPaths) || isBridgeServer(id, effectiveServer, bridgeServerPaths)) {
      // Codex validates the transport shape even for disabled entries. Keep a harmless, valid
      // placeholder so the recursive Bridge is neither loadable nor present as a child process.
      output.set(id, disabledMcpEntry(placeholderSource));
      bridgeServerIds.push(id);
      continue;
    }

    if (!validOriginal || hasUnsafeMcpSettings(server) || (server.enabled !== false
      && (hasUnsafeMcpSettings(effectiveServer) || missingMcpAuthentication(effectiveServer, env)))) {
      output.set(id, disabledMcpEntry(placeholderSource));
      unavailableMcpServers.push(id);
      continue;
    }
    output.set(id, server);
    if (effectiveServer.enabled !== false) {
      for (const name of referencedEnvironmentNames(effectiveServer)) forwardedEnvironmentNames.add(name);
    }
  }
  return { servers: Object.fromEntries(output), bridgeServerIds, forwardedEnvironmentNames };
}

function safeMarketplaceSource(source) {
  const location = typeof source === "string" ? source : source?.source;
  if (typeof location !== "string" || !location.trim() || /[\x00-\x1f]/.test(location) || SECRET_VALUE.test(location)) return false;
  if (/^https?:\/\//i.test(location)) return safeMcpUrl(location);
  if (/^(?:git|ssh|file):\/\//i.test(location)) {
    const url = URL.parse(location);
    return Boolean(url && !url.password && (url.protocol === "ssh:" || !url.username) && !/[?#]/.test(location));
  }
  // Relative and absolute local paths, Windows drive paths and Git's SCP-style syntax.
  return !location.includes("://") && !/[?#]/.test(location);
}

function sanitizeMarketplaces(input = {}) {
  const output = new Map();
  const unavailable = [];
  for (const [name, source] of Object.entries(input || {})) {
    if (!safeMarketplaceSource(source)) {
      unavailable.push(name);
      continue;
    }
    output.set(name, clone(source));
  }
  return { marketplaces: Object.fromEntries(output), unavailable };
}

function sanitizePlugins(input = {}, unavailableMcpServers) {
  const output = new Map();
  for (const [id, original] of Object.entries(input || {})) {
    if (!isPlainObject(original)) continue;
    const plugin = clone(original);
    if (/^(?:bridge|agent[-_.]?mcp[-_.]?bridge|codex[-_.]?opencode[-_.]?mcp)(?:@|$)/i.test(id)) {
      plugin.enabled = false;
    }
    if (isPlainObject(plugin.mcp_servers)) {
      for (const [serverId, settings] of Object.entries(plugin.mcp_servers)) {
        if (KNOWN_BRIDGE_SERVER_ID.test(serverId) && isPlainObject(settings)) {
          settings.enabled = false;
          if (!unavailableMcpServers.includes(`${id}/${serverId}`)) unavailableMcpServers.push(`${id}/${serverId}`);
        }
      }
    }
    output.set(id, plugin);
  }
  return Object.fromEntries(output);
}

export function buildCodexInheritedConfig(primaryConfig, accountConfig, { bridgeServerPaths = [], env = process.env, allowInlineEnvConversion = true } = {}) {
  // The named CODEX_HOME supplies authentication. The primary user's customization and enablement
  // are authoritative; tools/plugins that exist only in the account home stay disabled.
  const merged = mergeTables(accountConfig, primaryConfig);
  merged.mcp_servers = { ...(accountConfig?.mcp_servers || {}), ...(primaryConfig?.mcp_servers || {}) };
  for (const id of Object.keys(accountConfig?.mcp_servers || {})) {
    if (!Object.hasOwn(primaryConfig?.mcp_servers || {}, id)) merged.mcp_servers[id] = { enabled: false };
  }
  merged.plugins = { ...(accountConfig?.plugins || {}), ...(primaryConfig?.plugins || {}) };
  for (const id of Object.keys(accountConfig?.plugins || {})) {
    if (!Object.hasOwn(primaryConfig?.plugins || {}, id)) merged.plugins[id] = { enabled: false };
  }
  merged.marketplaces = { ...(accountConfig?.marketplaces || {}), ...(primaryConfig?.marketplaces || {}) };
  const unavailableMcpServers = [];
  const sanitized = {};
  // Carry instruction settings, never account/model/permission overrides.
  if (typeof primaryConfig.developer_instructions === "string") sanitized.developer_instructions = primaryConfig.developer_instructions;
  if (Array.isArray(primaryConfig.project_doc_fallback_filenames) && primaryConfig.project_doc_fallback_filenames.every(name => typeof name === "string")) {
    sanitized.project_doc_fallback_filenames = [...primaryConfig.project_doc_fallback_filenames];
  }
  const marketplaceResult = sanitizeMarketplaces(merged.marketplaces);
  if (Object.keys(marketplaceResult.marketplaces).length) sanitized.marketplaces = marketplaceResult.marketplaces;
  const mcpResult = sanitizeMcpServers(merged.mcp_servers, {
    accountMcpServers: accountConfig?.mcp_servers || {}, bridgeServerPaths, env, allowInlineEnvConversion, unavailableMcpServers,
  });
  if (Object.keys(mcpResult.servers).length) sanitized.mcp_servers = mcpResult.servers;
  const plugins = sanitizePlugins(merged.plugins, unavailableMcpServers);
  const unavailableMarketplaces = marketplaceResult.unavailable;
  const unavailablePlugins = [];
  for (const [id, plugin] of Object.entries(plugins)) {
    const parts = pluginParts(id);
    if (parts && unavailableMarketplaces.includes(parts.marketplace) && plugin.enabled !== false) {
      plugin.enabled = false;
      unavailablePlugins.push(id);
    }
  }
  if (Object.keys(plugins).length) sanitized.plugins = plugins;
  // MCP OAuth tokens stay in the OS credential store. Never copy the main profile's file store.
  if (merged.mcp_oauth_credentials_store === "keyring") sanitized.mcp_oauth_credentials_store = "keyring";
  return {
    config: sanitized,
    forwardedEnv: Object.fromEntries([...mcpResult.forwardedEnvironmentNames]
      .map((name) => [name, environmentValue(env, name)])
      .filter(([, value]) => typeof value === "string")),
    bridgeServerIds: [...new Set(mcpResult.bridgeServerIds)],
    unavailableMcpServers: [...new Set(unavailableMcpServers)].sort(),
    unavailableMarketplaces: [...new Set(unavailableMarketplaces)].sort(),
    unavailablePlugins,
  };
}

function disabledConfigOverrides(config) {
  const tomlKey = (id) => JSON.stringify(id).replaceAll("\u007f", "\\u007f");
  const disabledEntries = (table) => Object.entries(table || {})
    .filter(([, entry]) => entry?.enabled === false)
    .map(([id]) => `${tomlKey(id)} = { enabled = false }`);
  const servers = disabledEntries(config.mcp_servers);
  const plugins = [];
  for (const [id, entry] of Object.entries(config.plugins || {})) {
    if (entry.enabled === false) {
      plugins.push(`${tomlKey(id)} = { enabled = false }`);
      continue;
    }
    const nestedServers = disabledEntries(entry.mcp_servers);
    if (nestedServers.length) plugins.push(`${tomlKey(id)} = { mcp_servers = { ${nestedServers.join(", ")} } }`);
  }
  // CLI overrides outrank trusted project config. An inline table keeps dotted server IDs literal.
  return [
    ...(servers.length ? [`mcp_servers={ ${servers.join(", ")} }`] : []),
    ...(plugins.length ? [`plugins={ ${plugins.join(", ")} }`] : []),
  ];
}

export async function createCodexWorkerProfile({ sourceHome, workerHome, env = process.env, bridgeServerPaths = [], profileId } = {}) {
  const primaryRequestedHome = path.resolve(String(sourceHome || ""));
  const accountRequestedHome = path.resolve(String(workerHome || sourceHome || ""));
  const id = profileId || `bridge-${randomBytes(12).toString("hex")}`;
  if (!path.isAbsolute(primaryRequestedHome) || !path.isAbsolute(accountRequestedHome) || !CODEX_PROFILE_ID.test(id)) {
    throw new Error("A Codex worker profile needs absolute profile homes and a safe temporary profile ID.");
  }
  let primaryHome;
  let accountHome;
  try {
    [primaryHome, accountHome] = await Promise.all([realpath(primaryRequestedHome), realpath(accountRequestedHome)]);
  } catch { throw new Error("A Codex worker profile home is unavailable."); }
  for (const home of new Set([primaryHome, accountHome])) {
    let details;
    try { details = await lstat(home); } catch { throw new Error("A Codex worker profile home is unavailable."); }
    if (details.isSymbolicLink() || !details.isDirectory()) throw new Error("A Codex worker profile home must be a real directory.");
  }
  const [primaryConfig, accountConfig] = await Promise.all([readCodexConfig(primaryHome), readCodexConfig(accountHome)]);
  const profilePath = path.join(accountHome, `${id}.config.toml`);
  let existingProfile;
  try {
    existingProfile = await lstat(profilePath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw new Error("The selected Codex profile path could not be checked.");
  }
  if (existingProfile) throw new Error("A temporary Codex worker profile ID already exists.");
  const inherited = buildCodexInheritedConfig(primaryConfig, accountConfig, { bridgeServerPaths, env });
  if (inherited.unavailableMarketplaces.some((name) => Object.hasOwn(accountConfig.marketplaces || {}, name)
    && !safeMarketplaceSource(accountConfig.marketplaces[name]))) {
    throw new Error("An unsafe Codex marketplace remains in the selected account's base configuration.");
  }
  const pluginInheritance = await inheritCodexPluginCaches(inherited.config, primaryHome, accountHome);
  const unavailablePlugins = [...new Set([...inherited.unavailablePlugins, ...pluginInheritance.unavailablePlugins])].sort();
  for (const id of unavailablePlugins) {
    if (isPlainObject(inherited.config.plugins?.[id])) inherited.config.plugins[id].enabled = false;
  }
  const skillInheritance = primaryHome === accountHome
    ? { unavailableSkills: [], digests: [] }
    : await inheritCodexSkills(primaryHome, accountHome);
  const unavailableSkills = skillInheritance.unavailableSkills;
  const ruleSources = [];
  if (primaryHome !== accountHome) {
    const rules = path.join(primaryHome, "rules");
    let info;
    try {
      info = await lstat(rules);
    } catch (error) {
      if (error.code !== "ENOENT") throw new Error("The primary Codex command rules could not be inspected safely.");
    }
    if (info) {
      try {
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("unsafe rules directory");
        for (const name of (await readdir(rules)).sort()) {
          if (!name.endsWith(".rules")) continue;
          const file = path.join(rules, name);
          const details = await lstat(file);
          if (!details.isFile() || details.isSymbolicLink() || details.size > 1024 * 1024 || ruleSources.length >= 1000) throw new Error("unsafe rules file");
          const content = await readFile(file);
          ruleSources.push({ name, content, sha256: createHash("sha256").update(content).digest("hex") });
        }
      } catch {
        throw new Error("The primary Codex command rules could not be inherited safely; inspect the selected account's rules directory.");
      }
    }
  }
  const text = Object.keys(inherited.config).length ? stringify(inherited.config) : "";
  const digest = createHash("sha256").update(JSON.stringify({
    config: text,
    plugins: pluginInheritance.digests,
    skills: skillInheritance.digests,
    rules: ruleSources.map(({ name, sha256 }) => ({ name, sha256 })),
    unavailablePlugins,
    unavailableSkills,
    unavailableMcpServers: inherited.unavailableMcpServers,
    unavailableMarketplaces: inherited.unavailableMarketplaces,
  })).digest("hex");
  let handle;
  let profileCreated = false;
  const rulePaths = [];
  let rulesDirCreated = false;
  const rulesDir = path.join(accountHome, "rules");
  const cleanupRules = async () => {
    let ok = true;
    // Refuse changed/replaced account roots instead of following them on cleanup.
    for (let index = 0; index < rulePaths.length; index++) {
      try {
        if ((await lstat(accountHome)).isSymbolicLink()) { ok = false; continue; }
        const rootDetails = await lstat(rulesDir);
        const fileDetails = await lstat(rulePaths[index]);
        if (!rootDetails.isDirectory() || rootDetails.isSymbolicLink() || !fileDetails.isFile() || fileDetails.isSymbolicLink()
          || createHash("sha256").update(await readFile(rulePaths[index])).digest("hex") !== ruleSources[index].sha256) { ok = false; continue; }
        await rm(rulePaths[index]);
      } catch (error) { if (error.code !== "ENOENT") ok = false; }
    }
    if (rulesDirCreated) {
      try {
        if ((await lstat(accountHome)).isSymbolicLink() || (await lstat(rulesDir)).isSymbolicLink()) ok = false;
        else await rmdir(rulesDir);
      } catch (error) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) ok = false; }
    }
    return ok;
  };
  try {
    if (ruleSources.length) {
      try { await mkdir(rulesDir); rulesDirCreated = true; } catch (error) { if (error.code !== "EEXIST") throw error; }
      await ensureSafeDirectory(accountHome, rulesDir);
      for (let index = 0; index < ruleSources.length; index++) {
        const file = path.join(rulesDir, `bridge-${id}-${index}.rules`);
        const ruleHandle = await open(file, "wx", 0o600);
        rulePaths.push(file);
        try { await ruleHandle.writeFile(ruleSources[index].content); } finally { await ruleHandle.close(); }
      }
    }
    handle = await open(profilePath, "wx", 0o600);
    profileCreated = true;
    if (text) await handle.writeFile(text, "utf8");
    await handle.close();
  } catch (error) {
    await handle?.close().catch(() => {});
    let cleanupOk = await cleanupRules();
    if (profileCreated) await rm(profilePath, { force: true }).catch(() => { cleanupOk = false; });
    const refused = new Error(error?.code === "EEXIST" ? "A temporary Codex worker profile ID already exists." : "The Codex worker profile configuration could not be created in its account home.");
    refused.cleanupFailed = !cleanupOk;
    refused.retainedPaths = cleanupOk ? [] : [...rulePaths, ...(profileCreated ? [profilePath] : [])];
    if (!cleanupOk) refused.message += " Cleanup failed; owned profile paths were retained for review.";
    throw refused;
  }
  let cleaned = false;
  return {
    id,
    path: profilePath,
    profilePath,
    rulePaths,
    sha256: digest,
    forwardedEnv: inherited.forwardedEnv,
    configOverrides: disabledConfigOverrides(inherited.config),
    bridgeServerIds: inherited.bridgeServerIds,
    unavailableMcpServers: inherited.unavailableMcpServers,
    unavailableMarketplaces: inherited.unavailableMarketplaces,
    unavailablePlugins,
    unavailableSkills,
    cleanup: async () => {
      if (cleaned) return { ok: true };
      try {
        await rm(profilePath, { force: true });
        const ok = await cleanupRules();
        cleaned = ok;
        return { ok, ...(ok ? {} : { error: "temporary Codex rules changed and were retained for review" }) };
      } catch { return { ok: false, error: "temporary Codex worker profile could not be removed" }; }
    },
  };
}
