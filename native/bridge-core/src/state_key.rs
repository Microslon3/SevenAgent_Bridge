//! Queue-request key custody: atomic creation, link-safe opening, identity
//! checks and permission tightening.

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::{Value, json};
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};

const KEY_BYTES: usize = 32;

#[derive(Debug, Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum StateKeyRequest {
    Ensure { key_path: String },
}

pub fn handle(request: StateKeyRequest) -> Value {
    match request {
        StateKeyRequest::Ensure { key_path } => match ensure(Path::new(&key_path)) {
            Ok((key, created)) => json!({
                "ok": true,
                "key": STANDARD.encode(key),
                "created": created,
            }),
            Err(error) => json!({
                "ok": false,
                "errorType": "state_key_unavailable",
                "error": error,
            }),
        },
    }
}

fn random_bytes<const N: usize>() -> Result<[u8; N], String> {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
    Ok(bytes)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(windows)]
fn is_reparse(metadata: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    metadata.file_attributes() & 0x400 != 0
}

#[cfg(not(windows))]
fn is_reparse(metadata: &Metadata) -> bool {
    metadata.file_type().is_symlink()
}

#[cfg(unix)]
fn same_file(entry: &Metadata, opened: &Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    opened.is_file()
        && opened.ino() != 0
        && entry.ino() == opened.ino()
        && entry.dev() == opened.dev()
}

#[cfg(windows)]
fn same_file(entry: &Metadata, opened: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    opened.is_file()
        && opened.file_index().is_some_and(|index| index != 0)
        && entry.file_index() == opened.file_index()
        && (entry.volume_serial_number() == opened.volume_serial_number()
            || entry.volume_serial_number() == Some(0))
}

fn assert_no_linked_path(target: &Path) -> Result<(), String> {
    if !target.is_absolute() {
        return Err("State key path must be absolute.".to_owned());
    }
    let mut current = PathBuf::new();
    for component in target.components() {
        current.push(component.as_os_str());
        if matches!(component, Component::Prefix(_) | Component::RootDir) {
            continue;
        }
        let metadata = fs::symlink_metadata(&current)
            .map_err(|error| format!("State key path component is unavailable: {error}"))?;
        if is_reparse(&metadata) {
            return Err(format!(
                "State key path traverses a symbolic link or junction: {}",
                current.display()
            ));
        }
    }
    Ok(())
}

fn open_existing(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_FLAG_OPEN_REPARSE_POINT: never follow a reparse point.
        options.custom_flags(0x0020_0000);
    }
    options.open(path)
}

fn create_temporary(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
        options.custom_flags(libc::O_NOFOLLOW);
    }
    options.open(path)
}

#[cfg(unix)]
fn mode_is_private(metadata: &Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    metadata.permissions().mode() & 0o077 == 0
}

#[cfg(not(unix))]
fn mode_is_private(_metadata: &Metadata) -> bool {
    true
}

#[cfg(unix)]
fn tighten(file: &File) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let mut permissions = file.metadata()?.permissions();
    permissions.set_mode(0o600);
    file.set_permissions(permissions)
}

#[cfg(not(unix))]
fn tighten(_file: &File) -> std::io::Result<()> {
    Ok(())
}

fn read_key(path: &Path, allow_missing: bool) -> Result<Option<[u8; KEY_BYTES]>, String> {
    let entry = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if allow_missing && error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(None);
        }
        Err(error) => return Err(error.to_string()),
    };
    if is_reparse(&entry) || !entry.is_file() {
        return Err("Queue request key must be a regular file, not a link or special entry.".to_owned());
    }
    let file = open_existing(path).map_err(|error| error.to_string())?;
    let opened = file.metadata().map_err(|error| error.to_string())?;
    if !same_file(&entry, &opened) {
        return Err("Queue request key identity changed during open.".to_owned());
    }
    if opened.len() != KEY_BYTES as u64 {
        return Err(format!("Queue request key must be exactly {KEY_BYTES} bytes."));
    }
    if !mode_is_private(&opened) {
        tighten(&file).map_err(|error| error.to_string())?;
        if !mode_is_private(&file.metadata().map_err(|error| error.to_string())?) {
            return Err("Queue request key permissions must be 0600.".to_owned());
        }
    }
    assert_no_linked_path(path.parent().unwrap_or(path))?;
    let current = fs::symlink_metadata(path).map_err(|error| error.to_string())?;
    if !same_file(&current, &opened) {
        return Err("Queue request key identity changed during open.".to_owned());
    }
    let mut key = Vec::with_capacity(KEY_BYTES + 1);
    file.take((KEY_BYTES + 1) as u64)
        .read_to_end(&mut key)
        .map_err(|error| error.to_string())?;
    if key.len() != KEY_BYTES {
        return Err(format!("Queue request key must be exactly {KEY_BYTES} bytes."));
    }
    let mut bytes = [0u8; KEY_BYTES];
    bytes.copy_from_slice(&key);
    Ok(Some(bytes))
}

pub fn ensure(path: &Path) -> Result<([u8; KEY_BYTES], bool), String> {
    if !path.is_absolute() {
        return Err("State key path must be absolute.".to_owned());
    }
    let parent = path
        .parent()
        .ok_or_else(|| "State key path has no parent directory.".to_owned())?;
    if !parent.exists() {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(parent).map_err(|error| error.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
                .map_err(|error| error.to_string())?;
        }
    }
    assert_no_linked_path(parent)?;
    if let Some(key) = read_key(path, true)? {
        return Ok((key, false));
    }

    let key = random_bytes::<KEY_BYTES>()?;
    let suffix = hex(&random_bytes::<16>()?);
    let temporary = parent.join(format!(".queue-request.key-{}-{suffix}.tmp", std::process::id()));
    let result = (|| -> Result<([u8; KEY_BYTES], bool), String> {
        let mut file = create_temporary(&temporary).map_err(|error| error.to_string())?;
        file.write_all(&key).map_err(|error| error.to_string())?;
        tighten(&file).map_err(|error| error.to_string())?;
        file.sync_all().map_err(|error| error.to_string())?;
        drop(file);

        let temporary_entry =
            fs::symlink_metadata(&temporary).map_err(|error| error.to_string())?;
        if is_reparse(&temporary_entry)
            || !temporary_entry.is_file()
            || temporary_entry.len() != KEY_BYTES as u64
            || !mode_is_private(&temporary_entry)
        {
            return Err("Queue request temporary key is not a private regular file.".to_owned());
        }
        assert_no_linked_path(&temporary)?;

        match fs::hard_link(&temporary, path) {
            Ok(()) => Ok((key, true)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => read_key(path, false)?
                .map(|existing| (existing, false))
                .ok_or_else(|| "Queue request key vanished after link.".to_owned()),
            Err(error) => Err(error.to_string()),
        }
    })();
    let _ = fs::remove_file(&temporary);
    result
}

#[cfg(test)]
mod tests;
