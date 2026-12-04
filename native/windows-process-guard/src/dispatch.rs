use serde::Deserialize;
use std::ffi::{OsStr, OsString};
use std::io::{self, Read};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{self, Path, PathBuf};

const MAX_DISPATCH_BYTES: usize = 4 * 1024 * 1024;
const MAX_STDIN_BYTES: usize = 512 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Dispatch {
    command: String,
    args: Vec<String>,
    search_current_directory: bool,
    pub(crate) stdin_text: Option<String>,
}

impl Dispatch {
    pub(crate) fn read(mut input: impl Read) -> io::Result<Self> {
        let mut length = [0; 4];
        input.read_exact(&mut length)?;
        let length = u32::from_le_bytes(length) as usize;
        if length == 0 || length > MAX_DISPATCH_BYTES {
            return Err(io::Error::other("invalid Windows dispatch frame size"));
        }
        let mut message = vec![0; length];
        input.read_exact(&mut message)?;
        // Strings on the JSON wire use the same Unicode conversion as Node's spawn.
        let request: Self = serde_json::from_slice(&message)?;
        if request.args.iter().any(|arg| arg.contains('\0')) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "NUL in Windows dispatch request",
            ));
        }
        if request
            .stdin_text
            .as_ref()
            .is_some_and(|text| text.len() > MAX_STDIN_BYTES)
        {
            return Err(io::Error::other("Windows dispatch input is too large"));
        }
        Ok(request)
    }

    pub(crate) fn resolve(self) -> io::Result<(PathBuf, Vec<OsString>, Option<String>)> {
        let search_path = std::env::var_os("PATH");
        let executable = resolve_executable(
            &self.command,
            search_path.as_deref(),
            self.search_current_directory,
        )?;
        Ok((
            executable,
            self.args.into_iter().map(OsString::from).collect(),
            self.stdin_text,
        ))
    }
}

fn resolve_executable(
    command: &str,
    search_path: Option<&OsStr>,
    search_current_directory: bool,
) -> io::Result<PathBuf> {
    let path = Path::new(command);
    let name = command.rsplit(['\\', '/', ':']).next().unwrap_or_default();
    let extension = name
        .trim_end_matches(['.', ' '])
        .rsplit_once('.')
        .map(|(_, ext)| ext);
    let drive_path = command
        .strip_prefix(r"\\?\")
        .or_else(|| command.strip_prefix("//?/"))
        .unwrap_or(command);
    if command.contains(['\0', '"'])
        || drive_path
            .match_indices(':')
            .any(|(index, _)| index != 1 || !drive_path.as_bytes()[0].is_ascii_alphabetic())
        || extension
            .is_some_and(|ext| ext.eq_ignore_ascii_case("bat") || ext.eq_ignore_ascii_case("cmd"))
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Windows dispatch requires a shell-free executable",
        ));
    }
    if name.is_empty() || matches!(name, "." | "..") {
        return Err(io::ErrorKind::NotFound.into());
    }
    // Keep an explicitly pinned absolute .exe exact, even if a sibling has
    // an extra extension. The guard has always launched this form directly.
    if path.is_absolute()
        && path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
    {
        return Ok(path.to_owned());
    }

    let has_extension = name.find('.').is_some_and(|dot| dot + 1 < name.len());
    let find = |candidate: &Path| {
        if has_extension && candidate.is_file() {
            return Some(candidate.to_owned());
        }
        ["com", "exe"].into_iter().find_map(|extension| {
            let mut filename = candidate.as_os_str().to_owned();
            if !name.ends_with('.') {
                filename.push(".");
            }
            filename.push(extension);
            let file = PathBuf::from(filename);
            file.is_file().then_some(file)
        })
    };

    let found = if name != command {
        find(path)
    } else {
        let local = search_current_directory.then(|| find(path)).flatten();
        local.or_else(|| {
            search_path
                .and_then(|value| path_directories(value).find_map(|dir| find(&dir.join(path))))
        })
    };
    path::absolute(found.ok_or(io::ErrorKind::NotFound)?)
}

fn path_directories(value: &OsStr) -> impl Iterator<Item = PathBuf> {
    const SEMICOLON: u16 = b';' as u16;
    let is_quote = |c: u16| c == b'"' as u16 || c == b'\'' as u16;
    let units: Vec<_> = value.encode_wide().collect();
    let mut offset = 0;
    std::iter::from_fn(move || {
        while offset < units.len() {
            let rest = &units[offset..];
            let quoted_end = if is_quote(rest[0]) {
                rest[1..]
                    .iter()
                    .position(|&c| c == rest[0])
                    .map_or(rest.len(), |index| index + 2)
            } else {
                0
            };
            let end = rest[quoted_end..]
                .iter()
                .position(|&c| c == SEMICOLON)
                .map_or(rest.len(), |index| quoted_end + index);
            offset += end + 1;
            let entry = &rest[..end];
            let entry = entry
                .strip_prefix(&[b'"' as u16])
                .or_else(|| entry.strip_prefix(&[b'\'' as u16]))
                .unwrap_or(entry);
            let entry = entry
                .strip_suffix(&[b'"' as u16])
                .or_else(|| entry.strip_suffix(&[b'\'' as u16]))
                .unwrap_or(entry);
            if !entry.is_empty() {
                return Some(PathBuf::from(OsString::from_wide(entry)));
            }
        }
        None
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launch_frame_leaves_the_following_control_command_in_the_pipe() -> io::Result<()> {
        let json = br#"{"command":"node","args":["","a\"b"],"searchCurrentDirectory":true}"#;
        let mut frame = (json.len() as u32).to_le_bytes().to_vec();
        frame.extend(json);
        frame.push(b'C');
        let mut input = frame.as_slice();
        let request = Dispatch::read(&mut input)?;
        assert_eq!(request.command, "node");
        assert_eq!(request.args, ["", "a\"b"]);
        assert_eq!(input, b"C");
        assert!(Dispatch::read(&frame[..frame.len() - 2]).is_err());
        Ok(())
    }

    #[test]
    fn quoted_path_entries_can_contain_semicolons() {
        let list = OsStr::new(r#";"C:\dir;one";'C:\dir;two';relative;;"#);
        let paths = path_directories(list).collect::<Vec<_>>();
        assert_eq!(
            paths,
            [
                PathBuf::from(r"C:\dir;one"),
                PathBuf::from(r"C:\dir;two"),
                PathBuf::from("relative")
            ]
        );
    }
}
