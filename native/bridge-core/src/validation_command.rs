//! Lexical admission for operator-configured validation commands.

use serde::{Deserialize, Serialize};

const UNTERMINATED_QUOTE: &str = "Validation command has an unterminated quoted string.";

#[derive(Deserialize)]
#[serde(untagged)]
enum CommandInput {
    Text(String),
    Arguments(Vec<String>),
}

/// A normalized command and the Bridge's operator-supplied admission settings.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidationRequest {
    command: CommandInput,
    allowlist: Vec<String>,
    windows: bool,
    require_pinned_executable: bool,
}

/// The lexical verdict. The caller must attest the actual executable before launch.
#[derive(Debug, PartialEq, Serialize)]
#[serde(untagged)]
pub enum ValidationAdmission {
    Allowed {
        ok: bool,
        args: Vec<String>,
    },
    Rejected {
        ok: bool,
        #[serde(rename = "errorType")]
        error_type: &'static str,
        error: String,
    },
}

/// Parse a validation command and enforce its lexical restrictions.
///
/// ~~~
/// use bridge_core::validation_command::{ValidationRequest, admit_validation_command};
/// let request: ValidationRequest = serde_json::from_str(
///     r#"{"command":"git diff --check","allowlist":["git"],
///          "windows":false,"requirePinnedExecutable":true}"#,
/// ).unwrap();
/// let result = serde_json::to_value(admit_validation_command(request)).unwrap();
/// assert_eq!(result["args"], serde_json::json!(["git", "diff", "--check"]));
/// ~~~
pub fn admit_validation_command(request: ValidationRequest) -> ValidationAdmission {
    let args = match request.command {
        CommandInput::Text(text) => match parse_command(&text) {
            Ok(args) => args,
            Err(error) => return parse_rejection(error),
        },
        CommandInput::Arguments(args) => args,
    };
    let Some((command, tail)) = args.split_first() else {
        return parse_rejection("Validation command is empty.");
    };
    if let Some(error) = trust_error(
        command,
        tail,
        &request.allowlist,
        request.windows,
        request.require_pinned_executable,
    ) {
        ValidationAdmission::Rejected {
            ok: false,
            error_type: "validation_command_untrusted",
            error,
        }
    } else {
        ValidationAdmission::Allowed { ok: true, args }
    }
}

fn parse_rejection(error: &str) -> ValidationAdmission {
    ValidationAdmission::Rejected {
        ok: false,
        error_type: "validation_command_parse_error",
        error: error.to_owned(),
    }
}

fn js_whitespace(char: char) -> bool {
    matches!(
        char,
        '\u{0009}'..='\u{000D}' | ' ' | '\u{00A0}' | '\u{1680}' | '\u{2000}'..='\u{200A}'
        | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}'
    )
}

fn parse_command(input: &str) -> Result<Vec<String>, &'static str> {
    let mut chars = input.trim_matches(js_whitespace).chars().peekable();
    let mut words = Vec::new();
    let mut word = String::new();
    let mut quote = None;
    let mut token_started = false;
    while let Some(char) = chars.next() {
        if char == '\\' {
            token_started = true;
            if let Some(escaped) = chars.next_if(|next| match quote {
                Some(active) => *next == active || *next == '\\',
                None => js_whitespace(*next) || matches!(next, '\'' | '"' | '\\'),
            }) {
                word.push(escaped);
            } else {
                word.push(char);
            }
        } else if let Some(active) = quote {
            if active == char {
                quote = None;
            } else {
                word.push(char);
            }
        } else if matches!(char, '\'' | '"') {
            token_started = true;
            quote = Some(char);
        } else if js_whitespace(char) {
            if token_started {
                words.push(std::mem::take(&mut word));
                token_started = false;
            }
        } else {
            token_started = true;
            word.push(char);
        }
    }
    if quote.is_some() {
        return Err(UNTERMINATED_QUOTE);
    }
    if token_started {
        words.push(word);
    }
    Ok(words)
}

fn starts_with_drive(path: &str) -> bool {
    matches!(path.as_bytes(), [b'a'..=b'z' | b'A'..=b'Z', b':', ..])
}

fn executable_name(path: &str, windows: bool) -> String {
    let unqualified = if windows && starts_with_drive(path) {
        &path[2..]
    } else {
        path
    };
    let separator = |char| char == '/' || (windows && char == '\\');
    let basename = unqualified
        .trim_end_matches(separator)
        .rsplit(separator)
        .next()
        .unwrap_or_default()
        .to_lowercase();
    let suffixes = [".exe", ".cmd", ".bat", ".ps1"];
    suffixes
        .iter()
        .find_map(|suffix| basename.strip_suffix(suffix).map(str::to_owned))
        .unwrap_or(basename)
}

fn trust_error(
    command: &str,
    args: &[String],
    allowlist: &[String],
    windows: bool,
    strictly_pinned: bool,
) -> Option<String> {
    let executable = executable_name(command, windows);
    if !allowlist
        .iter()
        .any(|entry| executable_name(entry, windows) == executable)
    {
        return Some(format!(
            "Validation executable is not operator-allowlisted: {command}"
        ));
    }
    let executable = executable.as_str();
    if matches!(
        executable,
        "cmd" | "powershell" | "pwsh" | "bash" | "sh" | "wsl" | "npx" | "pnpx" | "bunx"
    ) {
        return Some(format!(
            "Shell, interpreter, and package-executor validation commands are forbidden: {command}"
        ));
    }
    if matches!(
        executable,
        "node" | "python" | "python3" | "py" | "bun" | "deno"
    ) {
        let python = matches!(executable, "python" | "python3" | "py");
        if let Some(argument) = forbidden_interpreter_arg(args, python) {
            return Some(format!(
                "Inline evaluation and module preloading are forbidden in validation commands: {command} {argument}"
            ));
        }
        let deno_command = args.iter().find(|argument| !argument.starts_with('-'));
        if executable == "deno"
            && deno_command
                .is_some_and(|argument| matches!(argument.to_lowercase().as_str(), "eval" | "repl"))
        {
            return Some(format!(
                "Inline evaluation is forbidden in validation commands: {command} {}",
                args.join(" ")
            ));
        }
    }
    if matches!(executable, "npm" | "pnpm" | "yarn" | "bun") && package_executor(args) {
        return Some(format!(
            "Package-executor validation subcommands are forbidden: {command} {}",
            args.join(" ")
        ));
    }
    if strictly_pinned && executable != "git" {
        return Some("Untrusted project policy may execute only a hash-pinned Git read/check vector. Package scripts and repository interpreters require an external sandbox.".into());
    }
    (executable == "git")
        .then(|| crate::validation_git_args::git_args_error(args, windows))
        .flatten()
}

fn package_executor(args: &[String]) -> bool {
    let mut first = true;
    for argument in args {
        if argument == "--" {
            break;
        }
        let option = argument.starts_with('-');
        if !option
            && matches!(
                argument.to_lowercase().as_str(),
                "exec" | "x" | "dlx" | "create" | "init" | "explore" | "node"
            )
        {
            return true;
        }
        if first && !option {
            return false;
        }
        first = false;
    }
    false
}

fn forbidden_interpreter_arg(args: &[String], python: bool) -> Option<&str> {
    let mut arguments = args.iter();
    while let Some(argument) = arguments.next() {
        if python {
            let Some(short_options) = argument.strip_prefix('-') else {
                break;
            };
            if matches!(argument.as_str(), "--" | "-") {
                break;
            }
            if argument == "--check-hash-based-pycs" {
                arguments.next();
                continue;
            }
            let interface =
                short_options.trim_start_matches(|char| "bBdEhiIOPqRsStuvVx?".contains(char));
            let (flag, operand) =
                interface.split_at(interface.chars().next().map_or(0, char::len_utf8));
            match flag {
                "m" => break,
                "c" => return Some(argument),
                "W" | "X" => {
                    let operand = if operand.is_empty() {
                        arguments.next().map(String::as_str).unwrap_or_default()
                    } else {
                        operand
                    };
                    if flag == "X" && (operand == "presite" || operand.starts_with("presite=")) {
                        return Some(argument);
                    }
                    continue;
                }
                _ => {}
            }
        }
        if interpreter_code_option(argument) {
            return Some(argument);
        }
    }
    None
}

fn interpreter_code_option(argument: &str) -> bool {
    let flag = argument
        .split('=')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let Some(option) = flag.strip_prefix('-') else {
        return false;
    };
    if let Some(long) = option.strip_prefix('-') {
        return matches!(
            long,
            "eval"
                | "print"
                | "import"
                | "require"
                | "loader"
                | "experimental-loader"
                | "experimental-default-type"
                | "env-file"
        ) || long.strip_prefix("inspect").is_some_and(|suffix| {
            suffix
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte == b'-')
        });
    }
    option.bytes().all(|byte| byte.is_ascii_lowercase()) && option.contains(['e', 'c', 'p', 'r'])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lexical_parser_keeps_empty_values_and_literal_windows_paths() {
        let input = r#"node "C:\Program Files\check.cjs" "" a\ b ""'' trail\"#;
        assert_eq!(
            parse_command(input).unwrap(),
            [
                "node",
                r"C:\Program Files\check.cjs",
                "",
                "a b",
                "",
                "trail\\"
            ]
        );
        assert_eq!(
            parse_command("\u{FEFF}node\u{2009}task"),
            Ok(vec!["node".into(), "task".into()])
        );
        assert_eq!(parse_command("node \"path"), Err(UNTERMINATED_QUOTE));
    }

    #[test]
    fn strict_git_requests_allow_only_check_vectors_and_bounded_pathspecs() {
        let accepted: ValidationRequest = serde_json::from_str(
            r#"{"command":["C:git.exe","diff","--check","--","src"],"allowlist":["git"],
                 "windows":true,"requirePinnedExecutable":true}"#,
        )
        .unwrap();
        assert!(matches!(
            admit_validation_command(accepted),
            ValidationAdmission::Allowed { .. }
        ));
        let rejected: ValidationRequest = serde_json::from_str(
            r#"{"command":["git","diff","--check","--","..\\outside"],"allowlist":["git"],
                 "windows":true,"requirePinnedExecutable":true}"#,
        )
        .unwrap();
        assert!(matches!(
            admit_validation_command(rejected),
            ValidationAdmission::Rejected {
                error_type: "validation_command_untrusted",
                ..
            }
        ));
    }
}
