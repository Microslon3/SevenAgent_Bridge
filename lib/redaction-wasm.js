// Synchronous WebAssembly loader for the Rust redaction core.
// The bridge redacts from synchronous log and persistence paths, so the
// async native-core process cannot be used here. When the wasm artifact is
// absent or malformed, callers fall back to the JavaScript rules.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_PATH = fileURLToPath(new URL(
  "../native/redaction-wasm/target/wasm32-unknown-unknown/release/redaction_wasm.wasm",
  import.meta.url,
));
const MODES = Object.freeze({ likely: 0, sensitive: 1, patch: 2 });
const encoder = new TextEncoder();
const decoder = new TextDecoder();

let loaded = false;
let wasm = null;

function candidates() {
  const files = [];
  if (process.env.CODEX_OPENCODE_REDACTION_WASM) files.push(process.env.CODEX_OPENCODE_REDACTION_WASM);
  if (["SERVER", "LIB", "RELEASE_MANIFEST", "RUNTIME"]
    .some((name) => String(process.env[`CODEX_OPENCODE_EXPECTED_${name}_SHA256`] || "").trim())) return files;
  if (process.env.CODEX_OPENCODE_RUST_CORE) {
    files.push(path.join(path.dirname(process.env.CODEX_OPENCODE_RUST_CORE), "redaction_wasm.wasm"));
  }
  files.push(DEFAULT_PATH);
  return files;
}

function load() {
  if (loaded) return wasm;
  loaded = true;
  for (const file of candidates()) {
    try {
      const module = new WebAssembly.Module(readFileSync(file));
      const instance = new WebAssembly.Instance(module, {});
      const exports = instance.exports;
      if (!(exports.memory instanceof WebAssembly.Memory)
        || typeof exports.alloc !== "function"
        || typeof exports.dealloc !== "function"
        || typeof exports.redact !== "function"
        || typeof exports.result_len !== "function"
        || typeof exports.result_error !== "function") continue;
      wasm = exports;
      return wasm;
    } catch { /* Try the next candidate. */ }
  }
  wasm = null;
  return wasm;
}

export function nativeRedact(mode, text) {
  const exports = load();
  if (!exports || !Object.hasOwn(MODES, mode)) return undefined;
  try {
    const input = encoder.encode(text);
    const pointer = exports.alloc(input.length);
    if (!pointer && input.length) return undefined;
    new Uint8Array(exports.memory.buffer, pointer, input.length).set(input);
    const resultPointer = exports.redact(MODES[mode], pointer, input.length);
    exports.dealloc(pointer, input.length);
    if (exports.result_error()) return undefined;
    const length = exports.result_len();
    if (!length) return "";
    if (!resultPointer) return undefined;
    const output = decoder.decode(new Uint8Array(exports.memory.buffer, resultPointer, length));
    exports.dealloc(resultPointer, length);
    return output;
  } catch {
    return undefined;
  }
}

export function redactionWasmAvailable() {
  return load() !== null;
}
