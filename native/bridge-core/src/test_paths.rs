use std::{
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

pub(crate) fn unique_temp_path(prefix: &str, suffix: &str) -> PathBuf {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let process = std::process::id();
    let sequence = NEXT.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir()
        .canonicalize()
        .unwrap()
        .join(format!("{prefix}-{process}-{timestamp}-{sequence}{suffix}"))
}
