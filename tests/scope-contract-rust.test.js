// Parity between lib/scope-contract.js and the native bridge core.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  applyProjectPolicyToJobs,
  formatScopeContractForPrompt,
  normalizeProjectAgentPolicy,
} from "../lib/scope-contract.js";
import { createScopeContractNative } from "../lib/scope-contract-native.js";

const suffix = process.platform === "win32" ? ".exe" : "";
const rustCore = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + suffix, import.meta.url));

const request = value => {
  const result = spawnSync(rustCore, ["--scope-contract-v1"], {
    input: JSON.stringify(value), encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};

const normalize = value => JSON.parse(JSON.stringify(value));
const jsNormalize = raw => {
  try {
    return { ok: true, value: normalize(normalizeProjectAgentPolicy(raw)) };
  } catch (error) {
    return { ok: false };
  }
};

test("project policy normalization agrees on valid and invalid inputs", () => {
  const corpus = [
    { version: 1 },
    { version: 1, owners: { "./src\\\\parser.js": "builder", app: ["builder", "reviewer"] } },
    { version: 1, sharedFiles: ["src/shared/**"], contracts: ["contracts/**"], serialOnly: ["src/index.js"], forbiddenEdits: ["private/**"] },
    { version: 1, finalValidationCommand: " npm test ", requiresWorktrees: true },
    { version: 1, finalValidationCommand: "" },
    { version: 1, unknown: true },
    { version: 2 },
    {},
    { version: 1, owners: [] },
    { version: 1, sharedFiles: "x" },
    { version: 1, sharedFiles: [1] },
    { version: 1, finalValidationCommand: 1 },
    { version: 1, requiresWorktrees: "yes" },
  ];
  for (const raw of corpus) {
    const expected = jsNormalize(raw);
    const actual = request({ operation: "normalizePolicy", raw });
    assert.equal(actual.ok, expected.ok, JSON.stringify(raw));
    if (expected.ok) assert.deepEqual(actual.policy, expected.value, JSON.stringify(raw));
  }
});

test("project policy application agrees on ownership, delegation and inference", () => {
  const policy = normalize(normalizeProjectAgentPolicy({
    version: 1,
    owners: { src: "builder", docs: ["reviewer"], tools: "builder" },
    sharedFiles: ["package.json"],
    contracts: ["contracts/**"],
    serialOnly: ["README.md"],
    forbiddenEdits: ["private/**"],
    requiresWorktrees: true,
  }));
  const jobs = [
    { agent: "builder", write: true },
    { agent: "builder", write: true, scope: { write: ["src"] } },
    { agent: "reviewer", scopeContract: { scope: { read: ["docs"] } }, delegation: { allowedEdits: ["docs/a"] } },
    { agent: "builder", lockedPaths: ["src/a"], allowedEdits: ["src/a"], delegation: { lockedPaths: ["src/b"], forbiddenEdits: ["docs/private"] } },
    { role: "nobody", allowedEdits: ["src/a"] },
  ];
  const expected = normalize(applyProjectPolicyToJobs(jobs, policy, { allowOwnershipInference: true }));
  const actual = request({ operation: "applyPolicy", jobs, policy, allowOwnershipInference: true });
  assert.equal(actual.ok, true);
  assert.deepEqual(actual.jobs, expected);
});

test("Scope Contract prompt formatting agrees with the JavaScript formatter", () => {
  const corpus = [
    {
      agent: "builder", role: "owner", mode: "write",
      scope: { read: [], write: [], forbidden: [] },
      allowedEdits: [], shared: [], serialOnly: [], actions: [],
      validationCommand: "", validation: { changedFilesMustBeWithinWriteScope: true, forbiddenFilesMustNotChange: true, readOnlyMustNotChangeFiles: true },
    },
    {
      agent: "builder", role: "owner", mode: "write",
      scope: { read: ["src/a"], write: ["src"], forbidden: [".env"] },
      allowedEdits: ["src"], shared: ["package.json"], serialOnly: ["README.md"],
      validationCommand: "npm test", actions: ["build", "test"],
      validation: { changedFilesMustBeWithinWriteScope: true, forbiddenFilesMustNotChange: true, readOnlyMustNotChangeFiles: false },
    },
    {
      agent: "reviewer", role: "", mode: "read",
      requiredTools: ["read", "grep"],
      modelRequirement: { provider: "demo", model: "review", variant: "low", requireRuntimeEvidence: true },
      scope: { read: ["docs"], write: [], forbidden: [] },
      allowedEdits: [], shared: [], serialOnly: [],
      validationCommand: "",
      selfCheckCommands: ["node check.js"],
      actions: [],
      validation: { changedFilesMustBeWithinWriteScope: true, forbiddenFilesMustNotChange: true, readOnlyMustNotChangeFiles: true },
    },
  ];
  for (const contract of corpus) {
    assert.equal(request({ operation: "formatContract", contract, spellMap: {} }).text,
      formatScopeContractForPrompt(contract), JSON.stringify(contract));
  }
  const contract = {
    agent: "builder", role: "", mode: "write",
    scope: { read: ["src/parser.js"], write: ["src/parser.js"], forbidden: [] },
    allowedEdits: ["src/parser.js"], shared: [], serialOnly: [], actions: [],
    validationCommand: "", validation: { changedFilesMustBeWithinWriteScope: true, forbiddenFilesMustNotChange: true, readOnlyMustNotChangeFiles: true },
  };
  const spell = values => values.map(value => value === "src/parser.js" ? "src/Parser.js" : value);
  const native = request({ operation: "formatContract", contract, spellMap: { "src/parser.js": "src/Parser.js" } });
  assert.equal(native.text, formatScopeContractForPrompt(contract, spell));
});

test("native adapter falls back to JavaScript when the core is unavailable", async () => {
  const adapter = createScopeContractNative({ runNativeCore: async () => null });
  const policy = normalize(await adapter.normalizeProjectAgentPolicy({ version: 1 }));
  assert.equal(policy.sharedFiles[0], "package.json");
  const jobs = await adapter.applyProjectPolicyToJobs([{ agent: "builder" }], policy);
  assert.equal(Array.isArray(jobs), true);
  assert.match(await adapter.formatScopeContractForPrompt({
    agent: "builder", role: "", mode: "read",
    scope: { read: ["src"], write: [], forbidden: [] },
    allowedEdits: [], shared: [], serialOnly: [], actions: [],
    validationCommand: "", validation: { changedFilesMustBeWithinWriteScope: true, forbiddenFilesMustNotChange: true, readOnlyMustNotChangeFiles: true },
  }), /Agent: builder/);
});
