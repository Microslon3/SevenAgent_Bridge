//! Read-only inspection of a Git patch for review and worktree summaries.

use serde::Serialize;

const MAX_PADDED_STAT_BYTES: usize = 16 * 1024 * 1024;
const HEADER: &str = "diff --git ";
const BINARY_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "bmp", "ico", "icns", "webp", "avif", "tif", "tiff", "psd", "pdf",
    "zip", "gz", "tgz", "bz2", "xz", "7z", "woff", "woff2", "ttf", "otf", "eot", "mp3", "mp4",
    "m4a", "wav", "ogg", "flac", "webm", "mov", "wasm",
];

/// File metadata, display statistics and binary paths requiring reviewer acknowledgement.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchAnalysis {
    files: Vec<PatchFile>,
    stat: String,
    unreadable_binary_paths: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PatchFile {
    path: String,
    added: usize,
    removed: usize,
    binary: bool,
    created: bool,
    deleted: bool,
    in_hunk: bool,
}

impl PatchFile {
    fn new(path: String) -> Self {
        Self {
            path,
            added: 0,
            removed: 0,
            binary: false,
            created: false,
            deleted: false,
            in_hunk: false,
        }
    }

    fn observe(&mut self, line: &str) {
        if self.in_hunk {
            self.added += usize::from(line.starts_with('+'));
            self.removed += usize::from(line.starts_with('-'));
        } else if line.starts_with("new file mode") {
            self.created = true;
        } else if line.starts_with("deleted file mode") {
            self.deleted = true;
        } else if line.starts_with("GIT binary patch") || line.starts_with("Binary files ") {
            self.binary = true;
        } else if line.starts_with("@@") {
            self.in_hunk = true;
        }
    }
}

/// Parse Git's review representation without executing Git or touching the filesystem.
///
/// The existing binary gate recognizes CRLF lines. The existing display parser uses
/// LF-delimited patch headers. The two views preserve their respective line endings.
/// Returns None if display padding would exceed the native calculation budget.
///
/// ~~~
/// use bridge_core::git_patch::analyze_git_patch;
/// let result = analyze_git_patch("diff --git a/a.txt b/a.txt\n@@\n-old\n+new\n");
/// let result = serde_json::to_value(result).unwrap();
/// assert_eq!(result["files"][0]["added"], 1);
/// assert_eq!(result["files"][0]["path"], "a.txt");
/// ~~~
pub fn analyze_git_patch(patch: &str) -> Option<PatchAnalysis> {
    let mut files = Vec::new();
    let mut unreadable_binary_paths = Vec::new();
    let mut current_file = None::<PatchFile>;
    let mut binary_path = None;

    for raw in patch.split_inclusive('\n') {
        let line = raw.strip_suffix('\n').unwrap_or(raw);
        let binary_line = raw.strip_suffix("\r\n").unwrap_or(line);
        if line.starts_with(HEADER) {
            if let Some(file) = current_file.take() {
                files.push(file);
            }
            let display_path = new_path(line);
            let gate_path = if binary_line == line {
                display_path.clone()
            } else {
                new_path(binary_line)
            };
            binary_path = match gate_path {
                Some(path) if known_binary_path(&path) => None,
                Some(path) => Some(path),
                None => Some(format!("{binary_line} (unparsed diff header)")),
            };
            current_file = display_path.map(PatchFile::new);
        } else {
            if let Some(file) = &mut current_file {
                file.observe(line);
            }
            if is_binary_marker(binary_line)
                && let Some(path) = binary_path.take()
            {
                unreadable_binary_paths.push(path);
            }
        }
    }

    if let Some(file) = current_file {
        files.push(file);
    }
    Some(PatchAnalysis {
        stat: diff_stat(&files)?,
        files,
        unreadable_binary_paths,
    })
}

fn known_binary_path(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, ext)| {
        BINARY_EXTENSIONS
            .iter()
            .any(|known| ext.eq_ignore_ascii_case(known))
    })
}

fn is_binary_marker(line: &str) -> bool {
    line == "GIT binary patch"
        || (line.starts_with("Binary files ")
            && line.ends_with(" differ")
            && line.len() >= "Binary files  differ".len()
            && !line.contains(['\r', '\u{2028}', '\u{2029}']))
}

fn new_path(line: &str) -> Option<String> {
    let rest = line.strip_prefix(HEADER)?;
    // The existing ECMAScript header matcher excludes all line terminators.
    if rest.contains(['\r', '\u{2028}', '\u{2029}']) {
        return None;
    }
    let new_side = if let Some((_, after)) = quoted_at(rest) {
        after.strip_prefix(' ')?
    } else {
        let old_side = rest.strip_prefix("a/")?;
        // A quoted new side takes precedence over an unquoted side. Each old path must
        // have a character after its a/ prefix, and each new path a character after b/.
        let old_side = old_side.get(old_side.chars().next()?.len_utf8()..)?;
        if let Some((_, quoted)) = old_side
            .split_once(" \"b/")
            .filter(|(_, rhs)| rhs.ends_with('"'))
        {
            &rest[rest.len() - quoted.len() - "\"b/".len()..]
        } else {
            let (_, unquoted) = old_side.split_once(" b/")?;
            if unquoted.is_empty() {
                return None;
            }
            &rest[rest.len() - unquoted.len() - "b/".len()..]
        }
    };

    let path = if let Some((path, after)) = quoted_at(new_side) {
        if !after.is_empty() {
            return None;
        }
        path.strip_prefix("b/")?.to_owned()
    } else {
        new_side.strip_prefix("b/")?.to_owned()
    };
    (!path.is_empty()).then_some(path)
}

fn quoted_at(text: &str) -> Option<(String, &str)> {
    let body = text.strip_prefix('"')?;
    let mut bytes = body.bytes().enumerate();
    while let Some((index, byte)) = bytes.next() {
        match byte {
            b'\\' => {
                bytes.next();
            }
            b'"' => return Some((unquote(&body[..index]), &body[index + 1..])),
            _ => {}
        }
    }
    None
}

fn unquote(body: &str) -> String {
    let mut bytes = body.as_bytes().iter().copied().peekable();
    let mut decoded = Vec::new();
    while let Some(byte) = bytes.next() {
        if byte == b'\\' {
            let mut probe = bytes.clone();
            if let (Some(a @ b'0'..=b'7'), Some(b @ b'0'..=b'7'), Some(c @ b'0'..=b'7')) =
                (probe.next(), probe.next(), probe.next())
            {
                let octal = ((a - b'0') << 6) | ((b - b'0') << 3) | (c - b'0');
                decoded.push(octal);
                bytes = probe;
                continue;
            }

            let escape = match bytes.peek() {
                Some(b'a') => Some(0x07),
                Some(b'b') => Some(0x08),
                Some(b't') => Some(0x09),
                Some(b'n') => Some(0x0a),
                Some(b'v') => Some(0x0b),
                Some(b'f') => Some(0x0c),
                Some(b'r') => Some(0x0d),
                Some(byte @ (b'"' | b'\\')) => Some(*byte),
                _ => None,
            };
            if let Some(escape) = escape {
                decoded.push(escape);
                bytes.next();
                continue;
            }
        }
        decoded.push(byte);
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

fn diff_stat(files: &[PatchFile]) -> Option<String> {
    if files.is_empty() {
        return Some(String::new());
    }
    let width = files
        .iter()
        .map(|file| file.path.encode_utf16().count())
        .max()
        .unwrap_or_default();
    if width.saturating_add(100).saturating_mul(files.len()) > MAX_PADDED_STAT_BYTES {
        return None;
    }
    let mut rows = Vec::with_capacity(files.len() + 1);
    let mut added = 0;
    let mut removed = 0;
    let mut created = 0;
    for file in files {
        let note = if file.created {
            " (new)"
        } else if file.deleted {
            " (deleted)"
        } else {
            ""
        };
        let counts = if file.binary {
            "binary".to_owned()
        } else {
            format!("+{} -{}", file.added, file.removed)
        };
        let padding = width - file.path.encode_utf16().count();
        rows.push(format!(" {}{:padding$} | {counts}{note}", file.path, ""));
        added += file.added;
        removed += file.removed;
        created += usize::from(file.created);
    }
    let new_count = if created == 0 {
        String::new()
    } else {
        format!(" ({created} new)")
    };
    rows.push(format!(
        " {} file{} changed{new_count}, {added} insertion{}(+), {removed} deletion{}(-)",
        files.len(),
        plural(files.len()),
        plural(added),
        plural(removed)
    ));
    Some(rows.join("\n"))
}

fn plural(count: usize) -> &'static str {
    if count == 1 { "" } else { "s" }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escaped_paths_and_hunk_content_survive_the_review() {
        let patch = concat!(
            "diff --git a/old.txt \"b/caf\\303\\251.txt\"\n",
            "new file mode 100644\n+++ b/ignored\n@@ -0 +1 @@\n",
            "+++ text content\n--- removed content\n",
            "diff --git \"a/missing-quote.png b/missing-quote.png\nGIT binary patch\n",
        );
        let report = analyze_git_patch(patch).unwrap();
        assert_eq!(report.files[0].path, "café.txt");
        assert_eq!(report.files[0].added, 1);
        assert_eq!(report.files[0].removed, 1);
        assert_eq!(
            report.unreadable_binary_paths,
            ["diff --git \"a/missing-quote.png b/missing-quote.png (unparsed diff header)"]
        );
        assert_eq!(
            report.stat,
            " café.txt | +1 -1 (new)\n 1 file changed (1 new), 1 insertion(+), 1 deletion(-)"
        );
    }

    #[test]
    fn binary_gate_reads_crlf_headers_even_when_display_parser_cannot() {
        let patch = concat!(
            "diff --git a/asset.PNG b/asset.PNG\r\nGIT binary patch\r\n",
            "diff --git a/readme.txt b/readme.txt\r\nBinary files x and y differ\r\n"
        );
        let report = analyze_git_patch(patch).unwrap();
        assert!(report.files.is_empty());
        assert_eq!(report.unreadable_binary_paths, ["readme.txt"]);
    }

    #[test]
    fn absurd_display_padding_is_rejected_before_rendering() {
        let wide = "x".repeat(4096);
        let patch = format!(
            "diff --git a/a b/{wide}\n{}",
            "diff --git a/a b/a\n".repeat(4096)
        );
        assert!(analyze_git_patch(&patch).is_none());
    }
}
