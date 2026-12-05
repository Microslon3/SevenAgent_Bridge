//! Shared secret redaction core.
//!
//! The same crate is compiled into the wasm wrapper used by Node and can be
//! exercised by the native test harness.

mod patch;
pub mod patterns;
mod pem;

pub use patch::patch_likely_secret_lines;

/// The native pass could not complete, so the caller must use the JavaScript
/// fallback rather than risk leaving a secret in place.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RedactionError;

impl std::fmt::Display for RedactionError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("redaction rule exceeded its safe bounds")
    }
}

impl std::error::Error for RedactionError {}

/// Remove whole private-key blocks and credential-shaped tokens.
pub fn redact_likely(value: &str) -> Result<String, RedactionError> {
    let blocks = pem::redact_private_key_blocks(value);
    patterns::redact_likely_text(&blocks)
}

/// Greedy log and persistence redaction.
pub fn redact_sensitive(value: &str) -> Result<String, RedactionError> {
    let blocks = pem::redact_private_key_blocks(value);
    patterns::redact_sensitive_text(&blocks)
}

#[cfg(test)]
mod tests;
