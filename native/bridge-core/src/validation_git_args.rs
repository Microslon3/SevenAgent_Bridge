//! Argument allowlists for read/check-only Git validation commands.

pub(crate) fn git_args_error(args: &[String], windows: bool) -> Option<String> {
    let subcommand = args
        .first()
        .map(|value| value.to_lowercase())
        .unwrap_or_default();
    if !matches!(
        subcommand.as_str(),
        "--version" | "diff" | "status" | "rev-parse" | "ls-files"
    ) {
        let name = if subcommand.is_empty() {
            "missing"
        } else {
            &subcommand
        };
        return Some(format!("Git validation subcommand is not allowed: {name}"));
    }
    if args.iter().any(|argument| {
        let flag = argument
            .split('=')
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        matches!(
            flag.as_str(),
            "-c" | "--config-env"
                | "--exec-path"
                | "--upload-pack"
                | "--receive-pack"
                | "--ext-diff"
                | "--textconv"
        )
    }) {
        return Some("Git validation arguments may not select aliases, helpers, alternate executables, or external diff programs.".into());
    }

    let rest = &args[1..];
    match subcommand.as_str() {
        "--version" => (!rest.is_empty()).then_some("git --version accepts no additional project-policy arguments.".into()),
        "status" => rest.iter().any(|flag| !matches!(flag.as_str(),
            "--short" | "--porcelain" | "--porcelain=v1" | "--porcelain=v2" | "--branch" |
            "--untracked-files=no" | "--untracked-files=normal" | "--untracked-files=all"))
            .then_some("Project-policy git status accepts only bounded porcelain/status flags and no path arguments.".into()),
        "diff" => git_diff_error(rest, windows),
        "rev-parse" => {
            let permitted = rest == ["--show-toplevel"] || rest == ["--is-inside-work-tree"]
                || rest == ["--verify", "HEAD"] || rest == ["HEAD"];
            (!permitted).then_some("Project-policy git rev-parse arguments are not an approved fixed vector.".into())
        }
        "ls-files" => {
            let separator = rest.iter().position(|item| item == "--");
            let options = separator.map_or(rest, |index| &rest[..index]);
            let pathspecs = separator.map_or(&[] as &[String], |index| &rest[index + 1..]);
            let permitted = options.iter().all(|flag| matches!(flag.as_str(),
                "--cached" | "--others" | "--exclude-standard" | "--error-unmatch"))
                && pathspecs.iter().all(|value| safe_pathspec(value, windows));
            (!permitted).then_some("Project-policy git ls-files arguments are not bounded to safe flags and repo-relative pathspecs.".into())
        }
        _ => unreachable!("checked above"),
    }
}

fn git_diff_error(args: &[String], windows: bool) -> Option<String> {
    let mut separator_count = 0;
    let mut saw_check = false;
    for item in args {
        if item == "--" {
            separator_count += 1;
        } else if separator_count == 0 && item.starts_with('-') {
            if !matches!(
                item.as_str(),
                "--check"
                    | "--cached"
                    | "--staged"
                    | "--no-ext-diff"
                    | "--no-textconv"
                    | "--ignore-submodules"
            ) {
                return Some(format!(
                    "Project-policy git diff option is forbidden: {item}"
                ));
            }
            saw_check |= item == "--check";
        } else if separator_count == 0 {
            return Some(format!(
                "Project-policy git diff revisions/operands are forbidden before --: {item}"
            ));
        } else if !safe_pathspec(item, windows) {
            return Some(format!(
                "Project-policy git diff pathspec is unsafe: {item}"
            ));
        }
    }
    if separator_count > 1 {
        return Some("Project-policy git diff accepts at most one -- pathspec separator.".into());
    }
    (!saw_check).then_some("Project-policy git diff must use --check.".into())
}

fn safe_pathspec(value: &str, windows: bool) -> bool {
    let rooted = value.starts_with('/') || (windows && value.starts_with('\\'));
    !value.is_empty()
        && !rooted
        && !matches!(value.as_bytes(), [b'a'..=b'z' | b'A'..=b'Z', b':', ..])
        && !value.split(['/', '\\']).any(|segment| segment == "..")
        && !value.bytes().any(|byte| byte.is_ascii_control())
}
