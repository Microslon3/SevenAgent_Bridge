//! Authenticated state envelopes (AES-256-GCM).
//!
//! Key custody, key-file identity and permissions checks stay in Node. The
//! native side receives the 32-byte key and owns only the envelope format:
//! `{v:1, alg:"aes-256-gcm", iv, tag, ciphertext}` with base64 fields.

use aes_gcm::aead::{Aead, AeadCore, OsRng, Payload};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::{Value, json};

const IV_BYTES: usize = 12;
const TAG_BYTES: usize = 16;
const KEY_BYTES: usize = 32;
const CIPHER: &str = "aes-256-gcm";

#[derive(Debug, Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum StateCryptoRequest {
    Encrypt {
        key: String,
        plaintext: String,
        aad: String,
    },
    Decrypt {
        key: String,
        envelope: String,
        aad: String,
        #[serde(default)]
        max_ciphertext_bytes: Option<usize>,
    },
}

pub fn handle(request: StateCryptoRequest) -> Value {
    match request {
        StateCryptoRequest::Encrypt {
            key,
            plaintext,
            aad,
        } => match encrypt(&key, &plaintext, &aad) {
            Ok(envelope) => json!({ "ok": true, "envelope": envelope }),
            Err(error) => failed(error),
        },
        StateCryptoRequest::Decrypt {
            key,
            envelope,
            aad,
            max_ciphertext_bytes,
        } => match decrypt(
            &key,
            &envelope,
            &aad,
            max_ciphertext_bytes.unwrap_or(usize::MAX),
        ) {
            Ok(plaintext) => json!({ "ok": true, "plaintext": plaintext }),
            Err(error) => failed(error),
        },
    }
}

fn failed(error: impl std::fmt::Display) -> Value {
    json!({ "ok": false, "errorType": "state_crypto_failed", "error": error.to_string() })
}

fn decode_key(key: &str) -> Result<[u8; KEY_BYTES], String> {
    let bytes = STANDARD
        .decode(key)
        .map_err(|_| "state key is not valid base64".to_owned())?;
    bytes
        .try_into()
        .map_err(|_| format!("state key must be exactly {KEY_BYTES} bytes"))
}

fn encrypt(key: &str, plaintext: &str, aad: &str) -> Result<String, String> {
    let key = decode_key(key)?;
    let plaintext = STANDARD
        .decode(plaintext)
        .map_err(|_| "plaintext is not valid base64".to_owned())?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| "invalid state key".to_owned())?;
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let ciphertext = cipher
        .encrypt(
            &nonce,
            Payload {
                msg: &plaintext,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "state encryption failed".to_owned())?;
    if ciphertext.len() < TAG_BYTES {
        return Err("state encryption produced a short tag".to_owned());
    }
    let (body, tag) = ciphertext.split_at(ciphertext.len() - TAG_BYTES);
    Ok(json!({
        "v": 1,
        "alg": CIPHER,
        "iv": STANDARD.encode(nonce),
        "tag": STANDARD.encode(tag),
        "ciphertext": STANDARD.encode(body),
    })
    .to_string())
}

fn decrypt(
    key: &str,
    envelope: &str,
    aad: &str,
    max_ciphertext_bytes: usize,
) -> Result<String, String> {
    let parsed: Value = serde_json::from_str(envelope)
        .map_err(|_| "state envelope is not valid JSON".to_owned())?;
    if parsed["v"] != 1 || parsed["alg"] != CIPHER {
        return Err("unsupported state envelope".to_owned());
    }
    let field = |name: &str| {
        parsed[name]
            .as_str()
            .ok_or_else(|| format!("invalid state envelope field: {name}"))
    };
    let iv = STANDARD
        .decode(field("iv")?)
        .map_err(|_| "state envelope iv is not valid base64".to_owned())?;
    let tag = STANDARD
        .decode(field("tag")?)
        .map_err(|_| "state envelope tag is not valid base64".to_owned())?;
    let ciphertext = STANDARD
        .decode(field("ciphertext")?)
        .map_err(|_| "state envelope ciphertext is not valid base64".to_owned())?;
    if iv.len() != IV_BYTES || tag.len() != TAG_BYTES || ciphertext.len() > max_ciphertext_bytes {
        return Err("invalid state envelope bounds".to_owned());
    }
    let key = decode_key(key)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| "invalid state key".to_owned())?;
    let mut sealed = ciphertext;
    sealed.extend_from_slice(&tag);
    let plaintext = cipher
        .decrypt(
            Nonce::from_slice(&iv),
            Payload {
                msg: &sealed,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "state envelope authentication failed".to_owned())?;
    Ok(STANDARD.encode(plaintext))
}

#[cfg(test)]
mod tests;
