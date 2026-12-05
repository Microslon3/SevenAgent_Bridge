//! Synchronous WebAssembly ABI for the redaction core.
//!
//! The bridge calls redaction from synchronous log and persistence paths, so
//! the async native-core process cannot serve it. This wrapper has only the
//! pointer plumbing; the rules live in the safe `redaction-core` crate.

use redaction_core::{patch_likely_secret_lines, redact_likely, redact_sensitive};
use std::sync::atomic::{AtomicU32, Ordering};

static RESULT_LEN: AtomicU32 = AtomicU32::new(0);
static ERROR: AtomicU32 = AtomicU32::new(0);

#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: u32) -> *mut u8 {
    let mut buffer = Vec::<u8>::with_capacity(len as usize);
    let pointer = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    pointer
}

/// # Safety
///
/// `pointer` must come from [`alloc`] or a previous `redact` result with the
/// same `len`, and must be freed exactly once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dealloc(pointer: *mut u8, len: u32) {
    if len == 0 {
        return;
    }
    // SAFETY: the pointer came from `alloc` or `publish` with this capacity,
    // and the caller frees it exactly once.
    unsafe {
        drop(Vec::from_raw_parts(pointer, 0, len as usize));
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn result_len() -> u32 {
    RESULT_LEN.load(Ordering::Relaxed)
}

#[unsafe(no_mangle)]
pub extern "C" fn result_error() -> u32 {
    ERROR.load(Ordering::Relaxed)
}

fn publish(output: String) -> *mut u8 {
    let bytes = output.into_bytes();
    if bytes.is_empty() {
        RESULT_LEN.store(0, Ordering::Relaxed);
        return std::ptr::null_mut();
    }
    let len = bytes.len() as u32;
    let mut buffer = bytes;
    let pointer = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    RESULT_LEN.store(len, Ordering::Relaxed);
    pointer
}

/// # Safety
///
/// `pointer` must reference `len` initialized bytes allocated by this module
/// and stay valid for the duration of the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn redact(mode: u32, pointer: *const u8, len: u32) -> *mut u8 {
    ERROR.store(0, Ordering::Relaxed);
    // SAFETY: the caller allocated `len` bytes at `pointer` and keeps them
    // alive for the duration of this call.
    let input = unsafe { std::slice::from_raw_parts(pointer, len as usize) };
    let text = std::str::from_utf8(input).unwrap_or("");
    let output = match mode {
        0 => redact_likely(text),
        2 => patch_likely_secret_lines(text).map(|hits| {
            let body = hits
                .iter()
                .map(usize::to_string)
                .collect::<Vec<_>>()
                .join(",");
            format!("[{body}]")
        }),
        _ => redact_sensitive(text),
    };
    match output {
        Ok(output) => publish(output),
        Err(_) => {
            ERROR.store(1, Ordering::Relaxed);
            RESULT_LEN.store(0, Ordering::Relaxed);
            std::ptr::null_mut()
        }
    }
}
