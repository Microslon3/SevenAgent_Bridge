//! Validates the payload at the Windows process guard's command-line boundary.

#![forbid(unsafe_code)]

use std::ffi::{OsStr, OsString};
use std::path::PathBuf;

/// Extracts an absolute `.exe` path and returns its remaining arguments unchanged.
///
/// The first argument must be `--`. The guard accepts executable files directly
/// so Windows cannot implicitly run a batch script through a command interpreter.
///
/// # Errors
///
/// Returns an error when the separator is missing or the executable is missing,
/// relative, or does not end in `.exe`.
///
/// ```
/// use bridge_windows_process_guard::parse_payload;
/// use std::ffi::OsString;
///
/// let exe = std::env::temp_dir().join("agent.exe");
/// let args = [OsString::from("--"), exe.clone().into_os_string(), OsString::from("")];
/// assert_eq!(parse_payload(args).unwrap(), (exe, vec![OsString::from("")]));
/// ```
pub fn parse_payload(
    args: impl IntoIterator<Item = OsString>,
) -> Result<(PathBuf, Vec<OsString>), &'static str> {
    let mut args = args.into_iter();
    if args.next().as_deref() != Some(OsStr::new("--")) {
        return Err("expected -- before the payload executable");
    }
    let executable = PathBuf::from(args.next().ok_or("missing payload executable")?);
    if !executable.is_absolute()
        || !executable
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
    {
        return Err("the payload must be an absolute .exe path");
    }
    Ok((executable, args.collect()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn refuses_missing_relative_and_batch_commands() {
        assert!(parse_payload([]).is_err());
        assert!(parse_payload([OsString::from("--")]).is_err());
        assert!(parse_payload([OsString::from("--"), OsString::from("node.exe")]).is_err());
        let batch = std::env::temp_dir().join("agent.cmd");
        assert!(parse_payload([OsString::from("--"), batch.into_os_string()]).is_err());
    }

    proptest! {
        #[test]
        fn forwards_literal_arguments(values in prop::collection::vec("[^\u{0}]{0,40}", 0..15)) {
            let exe = std::env::temp_dir().join("a path with spaces.EXE");
            let expected: Vec<OsString> = values.into_iter().map(OsString::from).collect();
            let args = [OsString::from("--"), exe.clone().into_os_string()]
                .into_iter().chain(expected.iter().cloned());
            prop_assert_eq!(parse_payload(args).unwrap(), (exe, expected.clone()));
        }
    }
}
