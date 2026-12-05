use super::*;
use std::time::{SystemTime, UNIX_EPOCH};

fn fixture() -> PathBuf {
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!("bridge-worktree-files-{suffix}"));
    fs::create_dir_all(root.join("sub")).unwrap();
    fs::write(root.join("a.txt"), b"abc").unwrap();
    fs::write(root.join("sub/b.txt"), b"hello").unwrap();
    root
}

#[test]
fn measure_counts_nested_files_and_bounds_the_walk() {
    let root = fixture();
    assert_eq!(measure(&root, 1000, 100).unwrap(), 8);
    assert!(measure(&root, 4, 100).unwrap() > 4);
    assert_eq!(measure(&root, 1000, 1).unwrap(), 1001);
    fs::write(root.join("not-a-directory"), b"x").unwrap();
    assert!(measure(&root.join("not-a-directory"), 1000, 100).is_err());
    let _ = fs::remove_dir_all(&root);
}

#[cfg(windows)]
fn make_link(target: &Path, link: &Path) -> bool {
    std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false)
}

#[cfg(unix)]
fn make_link(target: &Path, link: &Path) -> bool {
    std::os::unix::fs::symlink(target, link).is_ok()
}

#[test]
fn handle_dispatches_measure_and_discover() {
    let root = fixture();
    let measured = handle(WorktreeFilesRequest::Measure {
        root: root.to_string_lossy().into_owned(),
        max_bytes: 1000,
        max_entries: 100,
    });
    assert_eq!(measured["ok"], true);
    assert_eq!(measured["bytes"], 8);
    let discovered = handle(WorktreeFilesRequest::Discover {
        root: root.to_string_lossy().into_owned(),
        known_paths: Vec::new(),
        max_bytes: 1000,
        max_entries: 100,
    });
    assert_eq!(discovered["ok"], true);
    assert_eq!(discovered["rows"].as_array().unwrap().len(), 1);
    let missing = handle(WorktreeFilesRequest::Measure {
        root: root.join("missing").to_string_lossy().into_owned(),
        max_bytes: 1000,
        max_entries: 100,
    });
    assert_eq!(missing["ok"], false);
    let file_root = handle(WorktreeFilesRequest::Discover {
        root: root.join("a.txt").to_string_lossy().into_owned(),
        known_paths: Vec::new(),
        max_bytes: 1000,
        max_entries: 100,
    });
    assert_eq!(file_root["ok"], false);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn links_are_counted_but_never_followed() {
    let root = fixture();
    let outside = root.with_extension("target");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("outside.txt"), vec![b'x'; 100]).unwrap();
    let link = root.join("link");
    if !make_link(&outside, &link) {
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
        return;
    }
    let target_len = fs::read_link(&link).unwrap().to_string_lossy().len() as u64;
    assert_eq!(measure(&root, 10_000, 100).unwrap(), 8 + target_len);
    let rows = discover(&root, &[], 10_000, 100).unwrap();
    let row = rows
        .iter()
        .find(|row| row["path"] == link.to_string_lossy().as_ref())
        .unwrap();
    assert_eq!(row["status"], "cleanup_failed");
    assert_eq!(row["measuredBytes"], 10_001);
    assert!(rows.iter().all(|row| row["measuredBytes"] != 100));
    let _ = fs::remove_dir_all(&root);
    let _ = fs::remove_dir_all(&outside);
}

#[test]
fn discover_skips_known_paths_and_measures_new_directories() {
    let root = fixture();
    let known = vec![root.join("sub").to_string_lossy().into_owned()];
    assert!(discover(&root, &known, 1000, 100).unwrap().is_empty());
    let rows = discover(&root, &[], 1000, 100).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["path"], root.join("sub").to_string_lossy().as_ref());
    assert_eq!(rows[0]["status"], "retained");
    assert_eq!(rows[0]["measuredBytes"], 5);
    assert!(
        discover(&root.join("missing"), &[], 1000, 100)
            .unwrap()
            .is_empty()
    );
    let _ = fs::remove_dir_all(&root);
}
