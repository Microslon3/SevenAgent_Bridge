import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { assertUnlinkedStatePath } from "./state/project-paths.js";

const MAX_AUTH_BYTES = 1024 * 1024;
const authError = (kind, message) => Object.assign(new Error(message), { errorType: `sanitized_auth_${kind}` });
const unusable = () => authError("unusable", "The selected OpenCode V1 authorization source could not be read as a supported credential.");
const ambiguous = () => authError("ambiguous", "The sanitized OpenCode V1 account has multiple authorization sources. Select one supported source.");
const nonempty = value => typeof value === "string" && Boolean(value.trim()) && !value.includes("\0");

function uniqueTopLevelProviders(content, provider) {
  let depth = 0;
  let lastToken;
  let count = 0;
  for (const [token] of content.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\]:]/g)) {
    if (depth === 1 && token === ":" && lastToken?.startsWith('"')
      && JSON.parse(lastToken).replace(/\/+$/, "").toLowerCase() === provider && ++count > 1) throw ambiguous();
    if (token === "{" || token === "[") depth += 1;
    if (token === "}" || token === "]") depth -= 1;
    lastToken = token;
  }
}

function credentialForProvider(parsed, content, provider) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw unusable();
  uniqueTopLevelProviders(content, provider);
  if (!Object.hasOwn(parsed, provider)) return null;
  const entry = parsed[provider];
  if (entry?.type === "api" && nonempty(entry.key)) return { type: "api", key: entry.key };
  if (entry?.type === "oauth" && nonempty(entry.access) && nonempty(entry.refresh)
    && Number.isSafeInteger(entry.expires) && entry.expires >= 0
    && (entry.accountId === undefined || nonempty(entry.accountId))) {
    return { type: "oauth", access: entry.access, refresh: entry.refresh, expires: entry.expires,
      ...(entry.accountId === undefined ? {} : { accountId: entry.accountId }) };
  }
  throw unusable();
}

function isSameFile(entry, opened) {
  return entry.isFile() && entry.nlink === 1n && opened.isFile() && opened.ino !== 0n && entry.ino === opened.ino
    && (entry.dev === opened.dev || (process.platform === "win32" && entry.dev === 0n))
    && entry.size === opened.size && entry.mtimeNs === opened.mtimeNs && entry.ctimeNs === opened.ctimeNs;
}

async function fileCredential(directory, provider) {
  const file = path.join(directory, "auth.json");
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
  let handle;
  let bytes;
  try {
    await assertUnlinkedStatePath(file);
    const entry = await lstat(file, { bigint: true }).catch(error => { if (error.code === "ENOENT") return null; throw error; });
    if (!entry) return null;
    if (!entry.isFile() || entry.nlink !== 1n || entry.size === 0n || entry.size > BigInt(MAX_AUTH_BYTES)) throw unusable();
    handle = await open(file, flags);
    const opened = await handle.stat({ bigint: true });
    await assertUnlinkedStatePath(file);
    if (!isSameFile(entry, opened) || !isSameFile(await lstat(file, { bigint: true }), opened)) throw unusable();
    bytes = Buffer.alloc(Number(entry.size) + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (BigInt(length) !== entry.size) throw unusable();
    await assertUnlinkedStatePath(file);
    if (!isSameFile(await lstat(file, { bigint: true }), opened) || !isSameFile(opened, await handle.stat({ bigint: true }))) throw unusable();
    const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    return credentialForProvider(JSON.parse(content), content, provider);
  } catch (error) {
    throw error.errorType ? error : unusable();
  } finally {
    if (bytes) bytes.fill(0);
    if (handle) await handle.close();
  }
}

export async function selectSanitizedOpenCodeAuth({ provider, defaultDataDir, profile, env }) {
  if (provider !== "openai" || (profile && !profile.dataHome)) throw unusable();
  const allowKey = !profile && String(env.CODEX_OPENCODE_ALLOW_SENSITIVE_ENV || "").trim().toLowerCase() === "true"
    && String(env.CODEX_OPENCODE_PASSTHROUGH_ENV || "").split(",").some(name => name.trim() === "OPENAI_API_KEY");
  const key = allowKey ? env.OPENAI_API_KEY : undefined;
  const credential = await fileCredential(profile ? path.join(profile.dataHome, "opencode") : defaultDataDir, provider);
  if (key !== undefined && credential) throw ambiguous();
  if (key !== undefined) {
    if (!nonempty(key)) throw unusable();
    return { OPENAI_API_KEY: key };
  }
  if (credential) return { OPENCODE_AUTH_CONTENT: JSON.stringify({ [provider]: credential }) };
  throw authError("missing", "Sanitized OpenCode V1 requires the selected account's OpenAI login or an explicitly enabled default OpenAI API key.");
}
