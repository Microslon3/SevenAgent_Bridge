// Optional native AES-256-GCM state envelopes. Key custody stays in Node.
async function runCrypto(runNativeCore, request) {
  if (typeof runNativeCore !== "function") return undefined;
  const outcome = await runNativeCore("--state-crypto-v1", JSON.stringify(request));
  if (!outcome || typeof outcome !== "object" || typeof outcome.ok !== "boolean") return undefined;
  return outcome;
}

export function createStateCryptoNative({ runNativeCore = null } = {}) {
  return {
    async encrypt({ key, plaintext, aad }) {
      const outcome = await runCrypto(runNativeCore, { operation: "encrypt", key, plaintext, aad });
      if (!outcome || outcome.ok !== true || typeof outcome.envelope !== "string") return undefined;
      return outcome;
    },
    async decrypt({ key, envelope, aad, maxCiphertextBytes = null }) {
      const outcome = await runCrypto(runNativeCore, {
        operation: "decrypt", key, envelope, aad, maxCiphertextBytes,
      });
      if (!outcome || outcome.ok !== true || typeof outcome.plaintext !== "string") return undefined;
      return outcome;
    },
  };
}
