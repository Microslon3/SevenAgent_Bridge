// Native wasm redaction must match the JavaScript reference on the golden corpus.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  __redactionJavaScript,
  patchLikelySecretLines,
  redactLikelySecrets,
  redactSensitiveText,
} from "../lib/redaction.js";
import { redactionWasmAvailable } from "../lib/redaction-wasm.js";

const golden = JSON.parse(readFileSync(
  fileURLToPath(new URL("./fixtures/redaction-golden.json", import.meta.url)),
  "utf8",
));
const reference = __redactionJavaScript;
const required = Boolean(process.env.CODEX_OPENCODE_REDACTION_WASM);

test("the wasm redaction artifact is loaded", (t) => {
  if (!required && !redactionWasmAvailable()) {
    t.skip("CODEX_OPENCODE_REDACTION_WASM is not set");
    return;
  }
  assert.equal(redactionWasmAvailable(), true, "build native/redaction-wasm and point CODEX_OPENCODE_REDACTION_WASM at the .wasm");
});

test("likely and sensitive redaction match the JavaScript reference", (t) => {
  if (!redactionWasmAvailable()) {
    t.skip("wasm artifact is unavailable");
    return;
  }
  for (const input of [...golden.texts, ...golden.network]) {
    assert.equal(redactLikelySecrets(input), reference.redactLikelySecrets(input), `likely: ${JSON.stringify(input)}`);
    assert.equal(redactSensitiveText(input), reference.redactSensitiveText(input), `sensitive: ${JSON.stringify(input)}`);
  }
});

test("patch line hits match the JavaScript gate", (t) => {
  if (!redactionWasmAvailable()) {
    t.skip("wasm artifact is unavailable");
    return;
  }
  for (const patch of golden.patches) {
    assert.deepEqual(patchLikelySecretLines(patch), reference.patchLikelySecretLines(patch), patch);
  }
});

test("every golden secret is absent from both native redactors", (t) => {
  if (!redactionWasmAvailable()) {
    t.skip("wasm artifact is unavailable");
    return;
  }
  const secrets = [
    "G05bearerTokenValue1234567890abc", "G05googleOauthAccessTokenValue123",
    "G05jwtSignatureValue12", "G05openaiKeyValue1234567890", "G05stripeKeyValue123456",
    "G05slackBotToken", "G05githubTokenValue1234567890ab", "G05npmTokenValue00000000000000000000",
    "G05googleApiKeyValue12345678901234", "AKIAG05AWSKEY7654321", "G05gitlabTokenValue12345",
    "G05huggingFaceTokenValue1234567890ab", "G05googleClientSecret12345", "G05slackAppToken",
    "G05sendgridSecretValue12345", "G05pypiTokenValue123456", "G05dbPass99", "G05quotedApiKey42",
    "G05envPasswordValue7", "G05queryTokenValue1", "G05patchBearer1234567890", "G05patchQuoted42",
  ];
  const text = [...golden.texts, ...golden.patches].join("\n");
  for (const redactor of [redactLikelySecrets, redactSensitiveText]) {
    const output = redactor(text);
    for (const secret of secrets) assert.equal(output.includes(secret), false, `${redactor.name} kept ${secret}`);
  }
});

test("the native walk stays linear on a long run of blanks", (t) => {
  if (!redactionWasmAvailable()) {
    t.skip("wasm artifact is unavailable");
    return;
  }
  const input = `private_key=abcdefg1${" ".repeat(100_000)}x`;
  for (const redactor of [redactLikelySecrets, redactSensitiveText]) {
    const began = performance.now();
    redactor(input);
    assert.ok(performance.now() - began < 1000, `${redactor.name} is too slow`);
  }
});

test("a seeded fuzz corpus matches the JavaScript reference", (t) => {
  if (!redactionWasmAvailable()) {
    t.skip("wasm artifact is unavailable");
    return;
  }
  const fragments = [
    "password", "passwd", "secret", "api_key", "apiKey", "access_token", "refresh_token",
    "id_token", "auth_token", "client_secret", "credential", "AccountKey", "SharedAccessKey",
    "authorization", "cookie", "Bearer", "Basic", "ya29.", "1//0", "eyJ", "sk-", "rk-", "pk-",
    "sk_live_", "xoxb-", "ghp_", "github_pat_", "npm_", "AIza", "AKIA", "glpat-", "hf_",
    "GOCSPX-", "xapp-", "SG.", "pypi-AgEI", "https://hooks.slack.com/services/", "://",
    "user:pass99@", "=", ":", " ", "\"", "'", "\n", "\t", "+", "-", "_", ".", "/", "\\n",
    "A1b2C3d4E5f6G7h8", "00000000000000000000", "-----BEGIN PRIVATE KEY-----", "x", "9",
  ];
  let seed = 123456789;
  const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x80000000);
  for (let index = 0; index < 500; index += 1) {
    let text = "";
    const count = 1 + Math.floor(random() * 20);
    for (let part = 0; part < count; part += 1) text += fragments[Math.floor(random() * fragments.length)];
    assert.equal(redactLikelySecrets(text), reference.redactLikelySecrets(text), `likely fuzz: ${JSON.stringify(text)}`);
    assert.equal(redactSensitiveText(text), reference.redactSensitiveText(text), `sensitive fuzz: ${JSON.stringify(text)}`);
    const patch = `+${text}`;
    assert.deepEqual(patchLikelySecretLines(patch), reference.patchLikelySecretLines(patch), `patch fuzz: ${JSON.stringify(patch)}`);
  }
});

test("an unavailable wasm artifact falls back to the JavaScript rules", () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { redactLikelySecrets } from "./lib/redaction.js";
    process.stdout.write(redactLikelySecrets("DB_PASSWORD=G05envPasswordValue7"));
  `], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, CODEX_OPENCODE_REDACTION_WASM: "Z:\\missing\\redaction.wasm" },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.includes("G05envPasswordValue7"), false);
});
