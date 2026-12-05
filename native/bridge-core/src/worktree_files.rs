//! Filesystem probes for retained worktrees: byte measurement and discovery.
//!
//! The policy around when to measure, capacity limits and registry writes stay
//! in Node. This module owns only the deterministic directory walk: reparse
//! points and symlinks are never followed, and every entry is counted once.

use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum WorktreeFilesRequest {
    Measure {
        root: String,
        max_bytes: u64,
        max_entries: u64,
    },
    Discover {
        root: String,
        #[serde(default)]
        known_paths: Vec<String>,
        max_bytes: u64,
        max_entries: u64,
    },
}

pub fn handle(request: WorktreeFilesRequest) -> Value {
    match request {
        WorktreeFilesRequest::Measure {
            root,
            max_bytes,
            max_entries,
        } => match measure(Path::new(&root), max_bytes, max_entries) {
            Ok(bytes) => json!({ "ok": true, "bytes": bytes }),
            Err(error) => failed(error),
        },
        WorktreeFilesRequest::Discover {
            root,
            known_paths,
            max_bytes,
            max_entries,
        } => match discover(Path::new(&root), &known_paths, max_bytes, max_entries) {
            Ok(rows) => json!({ "ok": true, "rows": rows }),
            Err(error) => failed(error),
        },
    }
}

fn failed(error: impl std::fmt::Display) -> Value {
    json!({ "ok": false, "errorType": "worktree_files_unavailable", "error": error.to_string() })
}

#[cfg(windows)]
fn is_reparse(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    metadata.file_attributes() & 0x400 != 0
}

#[cfg(not(windows))]
fn is_reparse(metadata: &fs::Metadata) -> bool {
    metadata.file_type().is_symlink()
}

fn counted_size(path: &Path, metadata: &fs::Metadata) -> u64 {
    // Node's lstat reports a junction's reparse target length as st_size; Rust's
    // symlink_metadata reports zero for that directory entry.
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0
            && let Ok(target) = fs::read_link(path)
        {
            return target.to_string_lossy().len() as u64;
        }
    }
    metadata.len()
}

fn measure(root: &Path, max_bytes: u64, max_entries: u64) -> Result<u64, String> {
    let metadata = fs::symlink_metadata(root).map_err(|error| error.to_string())?;
    if is_reparse(&metadata) || !metadata.is_dir() {
        return Err("Retained worktree root is not a real directory.".to_owned());
    }
    let mut stack = vec![root.to_path_buf()];
    let mut bytes = 0u64;
    let mut entries_seen = 0u64;
    while let Some(directory) = stack.pop() {
        let entries = fs::read_dir(&directory).map_err(|error| error.to_string())?;
        for entry in entries {
            let entry = entry.map_err(|error| error.to_string())?;
            entries_seen += 1;
            if entries_seen > max_entries {
                return Ok(max_bytes.saturating_add(1));
            }
            let absolute = entry.path();
            if !absolute.starts_with(root) {
                return Ok(max_bytes.saturating_add(1));
            }
            let metadata = fs::symlink_metadata(&absolute).map_err(|error| error.to_string())?;
            if metadata.is_dir() && !is_reparse(&metadata) {
                stack.push(absolute);
            } else {
                bytes = bytes.saturating_add(counted_size(&absolute, &metadata));
                if bytes > max_bytes {
                    return Ok(bytes);
                }
            }
        }
    }
    Ok(bytes)
}

fn cleanup_failed(path: &Path, max_bytes: u64) -> Value {
    json!({
        "path": path.to_string_lossy(),
        "status": "cleanup_failed",
        "measuredBytes": max_bytes.saturating_add(1),
    })
}

fn discover(
    root: &Path,
    known_paths: &[String],
    max_bytes: u64,
    max_entries: u64,
) -> Result<Vec<Value>, String> {
    let known: HashSet<PathBuf> = known_paths.iter().map(PathBuf::from).collect();
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.to_string()),
    };
    let mut rows = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;
        let absolute = entry.path();
        if known.contains(&absolute) {
            continue;
        }
        match fs::symlink_metadata(&absolute) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => rows.push(cleanup_failed(&absolute, max_bytes)),
            Ok(metadata) => {
                if metadata.is_dir() && !is_reparse(&metadata) {
                    match measure(&absolute, max_bytes, max_entries) {
                        Ok(bytes) => rows.push(json!({
                            "path": absolute.to_string_lossy(),
                            "status": "retained",
                            "measuredBytes": bytes,
                        })),
                        Err(_) => rows.push(cleanup_failed(&absolute, max_bytes)),
                    }
                } else if is_reparse(&metadata) {
                    rows.push(cleanup_failed(&absolute, max_bytes));
                }
            }
        }
    }
    Ok(rows)
}

#[cfg(test)]
mod tests;
