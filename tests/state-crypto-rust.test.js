// Native AES-256-GCM state envelopes must interoperate with node:crypto.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createStateCryptoNative } from "../lib/state-crypto-native.js";
import { createStateCrypto } from "../lib/state/crypto.js";

const suffix = process.platform === "win32" ? ".exe" : "";
const rustCore = process.env.CODEX_OPENCODE_RUST_CORE
  || fileURLToPath(new URL("../native/bridge-core/target/release/bridge-core" + suffix, import.meta.url));
const run = async (operation, input) => {
  const result = spawnSync(rustCore, [operation], { input, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};
const crypto = createStateCryptoNative({ runNativeCore: run });
const key = randomBytes(32);
const keyBase64 = key.toString("base64");
const aad = "queue-job-1";
const plaintext = Buffer.from("{\"prompt\":\"hello\"}");

test("Rust envelopes open with node:crypto and node envelopes open in Rust", async () => {
  const encrypted = await crypto.encrypt({
    key: keyBase64, plaintext: plaintext.toString("base64"), aad,
  });
  assert.equal(encrypted.ok, true);
  const envelope = JSON.parse(encrypted.envelope);
  assert.equal(envelope.v, 1);
  assert.equal(envelope.alg, "aes-256-gcm");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv, "base64"), { authTagLength: 16 });
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  const opened = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, "base64")), decipher.final()]);
  assert.deepEqual(opened, plaintext);

  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const sealed = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const nodeEnvelope = JSON.stringify({
    v: 1, alg: "aes-256-gcm", iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"), ciphertext: sealed.toString("base64"),
  });
  const decrypted = await crypto.decrypt({ key: keyBase64, envelope: nodeEnvelope, aad });
  assert.deepEqual(Buffer.from(decrypted.plaintext, "base64"), plaintext);
});

test("the AAD, tag and bounds are authenticated", async () => {
  const encrypted = await crypto.encrypt({
    key: keyBase64, plaintext: plaintext.toString("base64"), aad,
  });
  const envelope = JSON.parse(encrypted.envelope);
  assert.equal(await crypto.decrypt({ key: keyBase64, envelope: encrypted.envelope, aad: "other-job" }), undefined);
  const tampered = JSON.stringify({ ...envelope, tag: Buffer.alloc(16, 1).toString("base64") });
  assert.equal(await crypto.decrypt({ key: keyBase64, envelope: tampered, aad }), undefined);
  assert.equal(await crypto.decrypt({ key: keyBase64, envelope: encrypted.envelope, aad, maxCiphertextBytes: 1 }), undefined);
});

test("malformed replies and keys are ignored", async () => {
  const malformed = createStateCryptoNative({ runNativeCore: async () => ({ ok: "yes" }) });
  assert.equal(await malformed.encrypt({ key: keyBase64, plaintext: "eA==", aad: "" }), undefined);
  assert.equal(await crypto.encrypt({ key: "short", plaintext: "eA==", aad: "" }), undefined);
});

test("the state crypto runtime writes native envelopes readable without the native core", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-state-crypto-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = {
    effectiveBridgeStateDirectory: () => root,
    assertNoLinkedPath: async () => {},
    CONFIG: { maxSnapshotFileBytes: 1024 },
  };
  const native = createStateCrypto({ ...options, nativeCrypto: crypto });
  const envelope = await native.encryptQueueRequest({ prompt: "hello" }, "job-1");
  assert.equal(JSON.parse(envelope).v, 1);
  assert.deepEqual(await native.decryptQueueRequest(envelope, "job-1"), { prompt: "hello" });
  await assert.rejects(native.decryptQueueRequest(envelope, "job-2"));
  const nodeOnly = createStateCrypto(options);
  assert.deepEqual(await nodeOnly.decryptQueueRequest(envelope, "job-1"), { prompt: "hello" });
});
