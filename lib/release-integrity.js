// Release integrity: release manifest, managed source paths, plugin mode and the server/lib pins at startup.
// Extracted from server.js in modularization round M-001.

import path from "node:path";
import { listReleaseFiles, verifyLaunchIntegrity, verifyReleaseManifest as verifyManifest } from "../bin/lib-digest.js";
import { normalizePathForCompare } from "./paths.js";

// Runtime dependencies are supplied by the server so imports do not initialize bridge state.
export function createReleaseIntegrityRuntime({ BRIDGE_RUNTIME_DIR, CONFIG, DEFAULT_OPENCODE_CONFIG_DIR, OPENCODE_AGENT_DIR, OPENCODE_SKILL_DIR, RELEASE_REQUIRED_MANAGED_AGENTS, REQUIRED_MANAGED_SKILLS }) {
const requiredFiles = [
    "server.js",
    "package.json",
    "package-lock.json",
    "bin/process-supervisor.js",
    "bin/tui.js",
    "bin/e2e.js",
    "bin/e2e-contractor.js",
    "bin/e2e-concurrency.js",
    "bin/build-release.js",
    "bin/fresh-healthcheck.js",
    "opencode/.gitignore",
    "opencode/opencode.jsonc",
    "opencode/antigravity.json",
    "opencode/plugin-integrity-manifest.json",
    ...RELEASE_REQUIRED_MANAGED_AGENTS.map((agent) => `opencode/agents/${agent}.md`),
    ...REQUIRED_MANAGED_SKILLS.map((skill) => `opencode/skills/${skill}/SKILL.md`),
];
const verifyReleaseManifest = (root) => verifyManifest(root, process.env, requiredFiles);

function releaseManagedSourcePathError(releaseRoot, {
  configHome = process.env.XDG_CONFIG_HOME || path.dirname(DEFAULT_OPENCODE_CONFIG_DIR),
  agentDir = OPENCODE_AGENT_DIR,
  skillDir = OPENCODE_SKILL_DIR,
} = {}) {
  const expectedConfigHome = path.resolve(releaseRoot);
  const expectedAgentDir = path.join(path.resolve(releaseRoot), "opencode", "agents");
  const expectedSkillDir = path.join(path.resolve(releaseRoot), "opencode", "skills");
  if (normalizePathForCompare(configHome) !== normalizePathForCompare(expectedConfigHome)) {
    return `XDG_CONFIG_HOME must equal the verified release root ${expectedConfigHome}.`;
  }
  if (normalizePathForCompare(agentDir) !== normalizePathForCompare(expectedAgentDir)) {
    return `CODEX_OPENCODE_AGENT_DIR must equal the verified release path ${expectedAgentDir}.`;
  }
  if (normalizePathForCompare(skillDir) !== normalizePathForCompare(expectedSkillDir)) {
    return `CODEX_OPENCODE_SKILL_DIR must equal the verified release path ${expectedSkillDir}.`;
  }
  return "";
}

function immutableReleasePluginModeError({
  releasePinned = Boolean(String(process.env.CODEX_OPENCODE_EXPECTED_RELEASE_MANIFEST_SHA256 || "").trim()),
  allowExternalPlugins = CONFIG.allowExternalPlugins,
  openCodeCliMajor = CONFIG.openCodeCliMajor,
  externalPluginManifestPath = CONFIG.externalPluginManifestPath,
  expectedExternalPluginManifestSha256 = CONFIG.expectedExternalPluginManifestSha256,
  externalPluginAllowlist = CONFIG.externalPluginAllowlist,
} = {}) {
  if (releasePinned && allowExternalPlugins) {
    if (openCodeCliMajor === "2" && path.isAbsolute(String(externalPluginManifestPath || ""))
      && /^[a-f0-9]{64}$/.test(String(expectedExternalPluginManifestSha256 || ""))
      && Array.isArray(externalPluginAllowlist) && externalPluginAllowlist.length === 1
      && /^@[a-z0-9._-]+\/[a-z0-9._-]+@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/i.test(externalPluginAllowlist[0])) {
      return "";
    }
    return "Immutable releases must use pure mode and built-in authentication; external OAuth plugins share XDG_CONFIG_HOME with credential storage and are not supported.";
  }
  return "";
}

async function verifyReleaseIntegrity({ manifest } = {}) {
  const files = manifest === undefined ? await verifyLaunchIntegrity(BRIDGE_RUNTIME_DIR, process.env) : manifest;
  if (files) {
    for (const required of requiredFiles) {
      if (!Object.hasOwn(files, required)) throw new Error(`Bridge release manifest is missing required file: ${required}`);
    }
  }
  if (String(process.env.CODEX_OPENCODE_EXPECTED_RELEASE_MANIFEST_SHA256 || "").trim()) {
    const pluginModeError = immutableReleasePluginModeError();
    if (pluginModeError) {
      throw new Error(`Bridge release integrity check failed. ${pluginModeError}`);
    }
    if (!(CONFIG.openCodeCliMajor === "2" && CONFIG.allowExternalPlugins)) {
      const sourcePathError = releaseManagedSourcePathError(BRIDGE_RUNTIME_DIR);
      if (sourcePathError) {
        throw new Error(`Bridge release integrity check failed. ${sourcePathError}`);
      }
    }
  }
}
  return { listReleaseFiles, verifyReleaseManifest, releaseManagedSourcePathError, immutableReleasePluginModeError, verifyReleaseIntegrity };
}
