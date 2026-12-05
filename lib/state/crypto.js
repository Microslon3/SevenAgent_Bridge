// State key ownership and authenticated queue/journal encryption.
// Extracted from server.js in modularization round M-001.
// Filesystem access is deferred until an exported operation is called.

import path from "node:path";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, unlink } from "node:fs/promises";

const STATE_KEY_BYTES = 32;
const STATE_CIPHER = "aes-256-gcm";
const STATE_IV_BYTES = 12;
const STATE_TAG_BYTES = 16;

export function createStateCrypto({ effectiveBridgeStateDirectory, assertNoLinkedPath, CONFIG, nativeCrypto = null }) {
const QUEUE_REQUEST_KEY_PROMISES = new Map();

function queueRequestKeyPath() {
  return path.join(effectiveBridgeStateDirectory(), "queue-request.key");
}

function matchesOpenedKey(entry, opened) {
  // Windows can omit the volume ID from a pathname stat while providing it on the handle.
  return entry.isFile() && opened.isFile() && opened.ino !== 0n && entry.ino === opened.ino &&
    (entry.dev === opened.dev || (process.platform === "win32" && entry.dev === 0n));
}

async function readExistingKey(keyPath, allowMissing = false) {
  let entry;
  try {
    entry = await lstat(keyPath, { bigint: true });
  } catch (error) {
    if (allowMissing && error?.code === "ENOENT") return null;
    throw error;
  }
  if (!entry.isFile()) throw new Error("Queue request key must be a regular file, not a link or special entry.");

  // O_NONBLOCK prevents waiting on a special file if the pathname changes during open.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
  const handle = await open(keyPath, flags);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!matchesOpenedKey(entry, opened)) throw new Error("Queue request key identity changed during open.");
    if (opened.size !== BigInt(STATE_KEY_BYTES)) throw new Error(`Queue request key must be exactly ${STATE_KEY_BYTES} bytes.`);
    if (process.platform !== "win32" && (opened.mode & 0o077n) !== 0n) {
      await handle.chmod(0o600);
      const tightened = await handle.stat({ bigint: true });
      if ((tightened.mode & 0o077n) !== 0n) throw new Error("Queue request key permissions must be 0600.");
    }

    // On Windows, where O_NOFOLLOW is unavailable, also verify the name before using the handle.
    await assertNoLinkedPath(path.dirname(keyPath), "Queue state-key directory");
    const currentEntry = await lstat(keyPath, { bigint: true });
    if (!matchesOpenedKey(currentEntry, opened)) throw new Error("Queue request key identity changed during open.");

    const key = Buffer.alloc(STATE_KEY_BYTES + 1);
    let length = 0;
    while (length < key.length) {
      const { bytesRead } = await handle.read(key, length, key.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== STATE_KEY_BYTES) throw new Error(`Queue request key must be exactly ${STATE_KEY_BYTES} bytes.`);
    return key.subarray(0, STATE_KEY_BYTES);
  } finally {
    await handle.close();
  }
}

async function queueRequestKey() {
  const keyPath = queueRequestKeyPath();
  if (!QUEUE_REQUEST_KEY_PROMISES.has(keyPath)) {
    const promise = (async () => {
      await mkdir(path.dirname(keyPath), { recursive: true, mode: 0o700 });
      await assertNoLinkedPath(path.dirname(keyPath), "Queue state-key directory");
      const existing = await readExistingKey(keyPath, true);
      if (existing) return existing;
      const key = randomBytes(STATE_KEY_BYTES);
      const temporaryPath = path.join(path.dirname(keyPath), `.queue-request.key-${process.pid}-${randomBytes(16).toString("hex")}.tmp`);
      let temporaryHandle = null;
      let temporaryOwned = false;
      try {
        temporaryHandle = await open(temporaryPath, "wx", 0o600);
        temporaryOwned = true;
        if (!(await temporaryHandle.stat()).isFile()) {
          throw new Error("Queue request temporary key must be a regular file.");
        }
        await temporaryHandle.writeFile(key);
        if (process.platform !== "win32") await temporaryHandle.chmod(0o600);
        await temporaryHandle.sync();
        await temporaryHandle.close();
        temporaryHandle = null;
        await assertNoLinkedPath(temporaryPath, "Queue request temporary key");
        const temporaryDetails = await lstat(temporaryPath);
        if (temporaryDetails.isSymbolicLink() || !temporaryDetails.isFile()) {
          throw new Error("Queue request temporary key must be a regular file, not a link or special entry.");
        }
        if (temporaryDetails.size !== STATE_KEY_BYTES) throw new Error(`Queue request temporary key must be exactly ${STATE_KEY_BYTES} bytes.`);
        if (process.platform !== "win32" && (temporaryDetails.mode & 0o077) !== 0) {
          throw new Error("Queue request temporary key permissions must be 0600.");
        }
        // The final name appears only after the complete file is flushed. link never
        // replaces an existing winner; interrupted temporary names are not consulted.
        try {
          await link(temporaryPath, keyPath);
        } catch (error) {
          if (error?.code !== "EEXIST") throw error;
          return await readExistingKey(keyPath);
        }
        return key;
      } finally {
        try {
          if (temporaryHandle) await temporaryHandle.close();
        } finally {
          if (temporaryOwned) {
            try { await unlink(temporaryPath); }
            catch (error) { if (error?.code !== "ENOENT") throw error; }
          }
        }
      }
    })().catch((error) => {
      QUEUE_REQUEST_KEY_PROMISES.delete(keyPath);
      throw error;
    });
    QUEUE_REQUEST_KEY_PROMISES.set(keyPath, promise);
  }
  return QUEUE_REQUEST_KEY_PROMISES.get(keyPath);
}

async function encryptStateBytes(plaintext, aad) {
  const key = await queueRequestKey();
  if (nativeCrypto) {
    try {
      const outcome = await nativeCrypto.encrypt({
        key: key.toString("base64"),
        plaintext: Buffer.from(plaintext).toString("base64"),
        aad: String(aad),
      });
      if (outcome?.ok === true && typeof outcome.envelope === "string") return outcome.envelope;
    } catch { /* Fall back to node:crypto. */ }
  }
  const iv = randomBytes(STATE_IV_BYTES);
  const cipher = createCipheriv(STATE_CIPHER, key, iv, { authTagLength: STATE_TAG_BYTES });
  cipher.setAAD(Buffer.from(String(aad), "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return JSON.stringify({
    v: 1,
    alg: STATE_CIPHER,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  });
}

async function decryptStateBytes(parsed, aad, label, maxCiphertextBytes = Infinity) {
  if (parsed?.v !== 1 || parsed?.alg !== STATE_CIPHER) throw new Error(`Unsupported ${label} envelope.`);
  if ([parsed.iv, parsed.tag, parsed.ciphertext].some(value => typeof value !== "string")) {
    throw new Error(`Invalid ${label} envelope fields.`);
  }
  const iv = Buffer.from(parsed.iv, "base64");
  const tag = Buffer.from(parsed.tag, "base64");
  const ciphertext = Buffer.from(parsed.ciphertext, "base64");
  if (iv.length !== STATE_IV_BYTES || tag.length !== STATE_TAG_BYTES || ciphertext.length > maxCiphertextBytes) {
    throw new Error(`Invalid ${label} envelope bounds.`);
  }
  const key = await queueRequestKey();
  if (nativeCrypto) {
    try {
      const outcome = await nativeCrypto.decrypt({
        key: key.toString("base64"),
        envelope: JSON.stringify(parsed),
        aad: String(aad),
        maxCiphertextBytes: Number.isFinite(maxCiphertextBytes) ? maxCiphertextBytes : null,
      });
      if (outcome?.ok === true && typeof outcome.plaintext === "string") {
        return Buffer.from(outcome.plaintext, "base64");
      }
    } catch { /* Fall back to node:crypto. */ }
  }
  const decipher = createDecipheriv(STATE_CIPHER, key, iv, { authTagLength: STATE_TAG_BYTES });
  decipher.setAAD(Buffer.from(String(aad), "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

async function encryptQueueRequest(request, jobId) {
  return encryptStateBytes(Buffer.from(JSON.stringify(request), "utf8"), jobId);
}

async function decryptQueueRequest(envelope, jobId) {
  if (!envelope) return null;
  const plaintext = await decryptStateBytes(JSON.parse(envelope), jobId, "queue request");
  return JSON.parse(plaintext.toString("utf8"));
}

async function encryptIntegrationJournalBytes(value, aad) {
  return encryptStateBytes(Buffer.isBuffer(value) ? value : Buffer.from(value), aad);
}

async function decryptIntegrationJournalBytes(envelope, aad) {
  return decryptStateBytes(JSON.parse(String(envelope || "")), aad, "integration journal", CONFIG.maxSnapshotFileBytes + 1024);
}

  return { queueRequestKeyPath, queueRequestKey, encryptQueueRequest, decryptQueueRequest, encryptIntegrationJournalBytes, decryptIntegrationJournalBytes };
}
