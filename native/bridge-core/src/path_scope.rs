//! Lexical path normalization, glob matching and Scope Contract path rules.
//!
//! Filesystem probes (symlink boundaries and literal-name detection) stay in the
//! Node adapter, which supplies the resolved case mode and any existing literal
//! patterns. The functions here are pure and deterministic.

use regex::RegexBuilder;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const REPOSITORY_SCOPE_LOCK_PATH: &str = ".";

pub(crate) const SERIAL_ONLY_PATHS: &[&str] = &[
    "package.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lockb",
    "tsconfig.json",
    "tsconfig.*.json",
    "vite.config.*",
    "next.config.*",
    "nuxt.config.*",
    "webpack.config.*",
    "rollup.config.*",
    "eslint.config.*",
    ".eslintrc*",
    ".prettierrc*",
    ".env",
    ".env.*",
    "README.md",
    "CHANGELOG.md",
    "src/index.*",
    "src/main.*",
    "src/app.*",
    "src/routes/**",
    "app/routes/**",
    "db/migrations/**",
    "prisma/schema.prisma",
    "schema/**",
    "migrations/**",
    "packages/shared/**",
    "pyproject.toml",
    "setup.py",
    "setup.cfg",
    "requirements.txt",
    "requirements-dev.txt",
    "Pipfile",
    "Pipfile.lock",
    "poetry.lock",
    "uv.lock",
    "conftest.py",
    "tests/conftest.py",
    "CMakeLists.txt",
];

/// A path rule plan supplied by the parallel coordinator.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathPlan {
    #[serde(default)]
    pub lock_type: String,
    #[serde(default)]
    pub allowed_edits: Vec<String>,
    #[serde(default)]
    pub forbidden_edits: Vec<String>,
    #[serde(default)]
    pub shared_files: Vec<String>,
    #[serde(default)]
    pub serial_only: Vec<String>,
}

/// A native path/scope request from the Node frontend.
#[derive(Debug, Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PathScopeRequest {
    /// Normalize one or more lock paths.
    NormalizePaths {
        values: Value,
        #[serde(default)]
        cwd: String,
        #[serde(default)]
        case_mode: String,
    },
    /// Normalize the path fields of an already validated Scope Contract.
    NormalizeContract {
        contract: Value,
        #[serde(default)]
        cwd: String,
        #[serde(default)]
        case_mode: String,
    },
    /// Match one file against a list of allowed paths or globs.
    IsWithinAnyPath {
        file: String,
        #[serde(default)]
        allowed_paths: Vec<String>,
        #[serde(default)]
        cwd: String,
        #[serde(default)]
        case_mode: String,
        #[serde(default)]
        literal_patterns: Vec<String>,
    },
    /// Return the changed files outside an allowed set.
    UnsafeChangedFiles {
        #[serde(default)]
        changed_files: Vec<String>,
        #[serde(default)]
        allowed_paths: Vec<String>,
        #[serde(default)]
        cwd: String,
        #[serde(default)]
        case_mode: String,
        #[serde(default)]
        literal_patterns: Vec<String>,
    },
    /// Return the labels of changed files that hit a serial-only pattern.
    FindSerialOnlyMatches {
        #[serde(default)]
        paths: Vec<String>,
        #[serde(default)]
        serial_paths: Vec<String>,
        #[serde(default)]
        cwd: String,
        #[serde(default)]
        case_mode: String,
        #[serde(default)]
        literal_patterns: Vec<String>,
    },
    /// Report the path overlaps of two scopes.
    Overlaps {
        #[serde(default)]
        paths_a: Vec<String>,
        #[serde(default)]
        paths_b: Vec<String>,
        #[serde(default)]
        cwd: String,
        #[serde(default)]
        case_mode: String,
    },
    /// Post-run group verdict over all plans in one workspace.
    AssessGroup {
        #[serde(default)]
        changed_files: Vec<String>,
        #[serde(default)]
        plans: Vec<PathPlan>,
        #[serde(default)]
        cwd: String,
        #[serde(default)]
        case_mode: String,
        #[serde(default)]
        literal_patterns: Vec<String>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum CaseMode {
    Sensitive,
    Insensitive,
}

fn parse_case_mode(value: &str) -> CaseMode {
    if value == "sensitive" {
        CaseMode::Sensitive
    } else {
        CaseMode::Insensitive
    }
}

fn normalize_fs_case(value: &str, mode: CaseMode) -> String {
    match mode {
        CaseMode::Sensitive => value.to_owned(),
        CaseMode::Insensitive => value.to_lowercase(),
    }
}

/// Apply one path/scope request.
///
/// ```
/// use bridge_core::path_scope::{PathScopeRequest, handle};
/// let request: PathScopeRequest = serde_json::from_value(serde_json::json!({
///     "operation": "normalizePaths",
///     "values": ["src\\\\app.js", "./src//lib.js"]
/// })).unwrap();
/// let outcome = handle(request);
/// assert_eq!(outcome["paths"], serde_json::json!(["src/app.js", "src/lib.js"]));
/// ```
pub fn handle(request: PathScopeRequest) -> Value {
    match request {
        PathScopeRequest::NormalizePaths {
            values,
            cwd,
            case_mode,
        } => json!({
            "ok": true,
            "paths": normalize_lock_path_list_value(&values, &cwd, parse_case_mode(&case_mode)),
        }),
        PathScopeRequest::NormalizeContract {
            contract,
            cwd,
            case_mode,
        } => json!({
            "ok": true,
            "contract": normalize_contract(&contract, &cwd, parse_case_mode(&case_mode)),
        }),
        PathScopeRequest::IsWithinAnyPath {
            file,
            allowed_paths,
            cwd,
            case_mode,
            literal_patterns,
        } => json!({
            "ok": true,
            "within": is_within_any_path(
                &file,
                &allowed_paths,
                &cwd,
                parse_case_mode(&case_mode),
                &normalize_patterns(&literal_patterns, &cwd, parse_case_mode(&case_mode)),
            ),
        }),
        PathScopeRequest::UnsafeChangedFiles {
            changed_files,
            allowed_paths,
            cwd,
            case_mode,
            literal_patterns,
        } => json!({
            "ok": true,
            "files": unsafe_changed_files(
                &changed_files,
                &allowed_paths,
                &cwd,
                parse_case_mode(&case_mode),
                &normalize_patterns(&literal_patterns, &cwd, parse_case_mode(&case_mode)),
            ),
        }),
        PathScopeRequest::FindSerialOnlyMatches {
            paths,
            serial_paths,
            cwd,
            case_mode,
            literal_patterns,
        } => json!({
            "ok": true,
            "matches": find_serial_only_matches(
                &paths,
                &serial_paths,
                &cwd,
                parse_case_mode(&case_mode),
                &normalize_patterns(&literal_patterns, &cwd, parse_case_mode(&case_mode)),
            ),
        }),
        PathScopeRequest::Overlaps {
            paths_a,
            paths_b,
            cwd,
            case_mode,
        } => {
            let overlap = overlaps(&paths_a, &paths_b, &cwd, parse_case_mode(&case_mode));
            json!({ "ok": true, "overlap": overlap })
        }
        PathScopeRequest::AssessGroup {
            changed_files,
            plans,
            cwd,
            case_mode,
            literal_patterns,
        } => assess_group(
            &changed_files,
            &plans,
            &cwd,
            parse_case_mode(&case_mode),
            &normalize_patterns(&literal_patterns, &cwd, parse_case_mode(&case_mode)),
        ),
    }
}

pub(crate) fn normalize_list_value(value: &Value) -> Vec<String> {
    match value {
        Value::Null => Vec::new(),
        Value::Array(items) => items
            .iter()
            .filter_map(Value::as_str)
            .filter(|item| !item.is_empty())
            .map(str::to_owned)
            .collect(),
        Value::String(item) if !item.is_empty() => vec![item.clone()],
        Value::Number(item) => vec![item.to_string()],
        Value::Bool(item) => vec![item.to_string()],
        _ => Vec::new(),
    }
}

pub(crate) fn unique_list(values: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for value in values {
        let value = value.trim();
        if value.is_empty() {
            continue;
        }
        if seen.insert(value.to_owned()) {
            result.push(value.to_owned());
        }
    }
    result
}

fn normalize_lock_path_list_value(value: &Value, cwd: &str, mode: CaseMode) -> Vec<String> {
    let list = normalize_list_value(value);
    normalize_lock_path_list(&list, cwd, mode)
}

fn normalize_lock_path_list(values: &[String], cwd: &str, mode: CaseMode) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for value in unique_list(values) {
        let normalized = if cwd.is_empty() {
            normalize_lock_path(&value)
        } else {
            normalize_lock_path_for_cwd(&value, cwd, mode)
        };
        if !normalized.is_empty() && seen.insert(normalized.clone()) {
            result.push(normalized);
        }
    }
    result
}

pub(crate) fn normalize_lock_path_list_plain(values: &[String]) -> Vec<String> {
    normalize_lock_path_list(values, "", CaseMode::Sensitive)
}

fn normalize_patterns(values: &[String], cwd: &str, mode: CaseMode) -> HashSet<String> {
    values
        .iter()
        .map(|value| {
            if cwd.is_empty() {
                normalize_lock_path(value)
            } else {
                normalize_lock_path_for_cwd(value, cwd, mode)
            }
        })
        .filter(|value| !value.is_empty())
        .collect()
}

/// Trim, slash-normalize and collapse a lock path.
pub fn normalize_lock_path(value: &str) -> String {
    let raw = value.trim();
    if raw.is_empty() {
        return String::new();
    }
    let slash_normalized = raw.replace('\\', "/");
    let had_leading_slash = slash_normalized.starts_with('/');
    let segments: Vec<&str> = slash_normalized
        .split('/')
        .filter(|segment| !segment.is_empty() && *segment != ".")
        .collect();
    let mut normalized = segments.join("/");
    if had_leading_slash {
        normalized.insert(0, '/');
    }
    if normalized == "." {
        return normalized;
    }
    if normalized.ends_with("/**")
        && !normalized[..normalized.len() - 3].contains(['*', '?', '[', ']', '{', '}', '!'])
    {
        normalized.truncate(normalized.len() - 3);
        while normalized.len() > 1 && normalized.ends_with('/') {
            normalized.pop();
        }
    }
    while normalized.len() > 1 && normalized.ends_with('/') {
        normalized.pop();
    }
    if normalized.is_empty() && raw == "." {
        return ".".into();
    }
    normalized
}

fn has_parent_traversal_segment(value: &str) -> bool {
    value
        .replace('\\', "/")
        .split('/')
        .any(|segment| segment == "..")
}

fn is_absolute_path_like(value: &str) -> bool {
    let bytes = value.as_bytes();
    (bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'/' | b'\\'))
        || value.starts_with("\\\\")
        || value.starts_with('/')
}

fn is_drive_relative(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && !matches!(bytes.get(2), Some(b'/' | b'\\'))
}

fn normalize_components(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => result.push(prefix.as_os_str()),
            Component::RootDir => result.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                result.pop();
            }
            Component::Normal(part) => result.push(part),
        }
    }
    result
}

fn relative_lexical(target: &Path, base: &Path) -> String {
    if let Ok(relative) = target.strip_prefix(base) {
        let value = relative.to_string_lossy().replace('\\', "/");
        return if value.is_empty() { ".".into() } else { value };
    }
    let target_components: Vec<_> = target.components().collect();
    let base_components: Vec<_> = base.components().collect();
    let mut shared = 0;
    while shared < target_components.len()
        && shared < base_components.len()
        && target_components[shared] == base_components[shared]
    {
        shared += 1;
    }
    if shared == 0 && target.is_absolute() && base.is_absolute() {
        return target.to_string_lossy().replace('\\', "/");
    }
    let mut parts = Vec::new();
    for component in &base_components[shared..] {
        if matches!(component, Component::Normal(_)) {
            parts.push("..".to_owned());
        }
    }
    for component in &target_components[shared..] {
        if let Component::Normal(part) = component {
            parts.push(part.to_string_lossy().into_owned());
        }
    }
    if parts.is_empty() {
        ".".into()
    } else {
        parts.join("/")
    }
}

fn normalize_lock_path_for_cwd(value: &str, cwd: &str, mode: CaseMode) -> String {
    let raw = value.trim();
    let normalized = normalize_lock_path(raw);
    if normalized.is_empty()
        || cwd.is_empty()
        || has_parent_traversal_segment(raw)
        || is_drive_relative(raw)
    {
        return normalized;
    }
    let root = normalize_components(Path::new(cwd));
    let resolved = if is_absolute_path_like(raw) {
        let absolute = Path::new(raw);
        if !absolute.is_absolute() {
            // Drive-relative Windows syntax needs the operating system's cwd; let the
            // JavaScript compatibility path handle it.
            return normalized;
        }
        normalize_components(absolute)
    } else {
        normalize_components(&root.join(&normalized))
    };
    let relative = normalize_lock_path(&relative_lexical(&resolved, &root));
    let relative = if relative.is_empty() {
        REPOSITORY_SCOPE_LOCK_PATH.to_owned()
    } else {
        relative
    };
    normalize_fs_case(&relative, mode)
}

fn compare_path_candidates(value: &str, cwd: &str, mode: CaseMode) -> Vec<String> {
    let raw = if cwd.is_empty() {
        normalize_lock_path(value)
    } else {
        normalize_lock_path_for_cwd(value, cwd, mode)
    };
    if raw.is_empty() {
        return Vec::new();
    }
    vec![normalize_fs_case(
        raw.replace('\\', "/")
            .replace("//", "/")
            .trim_end_matches('/'),
        mode,
    )]
}

/// Compare normalized paths and return their first overlapping pair.
fn overlaps(paths_a: &[String], paths_b: &[String], cwd: &str, mode: CaseMode) -> Option<Value> {
    let right_paths: Vec<(String, String)> = paths_b
        .iter()
        .map(|value| {
            (
                value.clone(),
                if cwd.is_empty() {
                    normalize_lock_path(value)
                } else {
                    normalize_lock_path_for_cwd(value, cwd, mode)
                },
            )
        })
        .collect();
    for left_raw in paths_a {
        let left = if cwd.is_empty() {
            normalize_lock_path(left_raw)
        } else {
            normalize_lock_path_for_cwd(left_raw, cwd, mode)
        };
        for (right_raw, right) in &right_paths {
            if left == REPOSITORY_SCOPE_LOCK_PATH
                || *right == REPOSITORY_SCOPE_LOCK_PATH
                || left == *right
                || left.starts_with(&format!("{right}/"))
                || right.starts_with(&format!("{left}/"))
            {
                return Some(json!([left_raw, right_raw]));
            }
        }
    }
    None
}

fn escape_regex(value: &str) -> String {
    let mut escaped = String::new();
    for character in value.chars() {
        if matches!(
            character,
            '|' | '\\' | '{' | '}' | '(' | ')' | '[' | ']' | '^' | '$' | '+' | '?' | '.'
        ) {
            escaped.push('\\');
        }
        escaped.push(character);
    }
    escaped
}

fn glob_source_to_regex(glob: &str) -> String {
    let chars: Vec<char> = glob.chars().collect();
    let mut regex = String::new();
    let mut index = 0;
    while index < chars.len() {
        let character = chars[index];
        if character == '*' {
            if chars.get(index + 1) == Some(&'*') {
                let at_segment_start = index == 0 || chars[index - 1] == '/';
                if at_segment_start && chars.get(index + 2) == Some(&'/') {
                    regex.push_str("(?:.*/)?");
                    index += 3;
                } else {
                    regex.push_str(".*");
                    index += 2;
                }
            } else {
                regex.push_str("[^/]*");
                index += 1;
            }
        } else if character == '?' {
            regex.push_str("[^/]");
            index += 1;
        } else if character == '[' {
            let close = chars[index + 2..]
                .iter()
                .position(|value| *value == ']')
                .map(|offset| index + 2 + offset);
            let Some(close) = close else {
                regex.push_str("\\[");
                index += 1;
                continue;
            };
            let mut body: String = chars[index + 1..close].iter().collect();
            let negated = body.starts_with('!') || body.starts_with('^');
            if negated {
                body.remove(0);
            }
            let mut escaped = String::new();
            for item in body.chars() {
                match item {
                    '/' => {}
                    '\\' | ']' | '^' => {
                        escaped.push('\\');
                        escaped.push(item);
                    }
                    _ => escaped.push(item),
                }
            }
            if negated {
                if escaped.is_empty() {
                    regex.push_str("[^\\s\\S]");
                } else {
                    regex.push_str(&format!("[^/{escaped}]"));
                }
            } else if escaped.is_empty() {
                regex.push_str("[^\\s\\S]");
            } else {
                regex.push_str(&format!("[{escaped}]"));
            }
            index = close + 1;
        } else if character == '{' {
            let mut depth = 0;
            let mut close = None;
            let mut alternatives = Vec::new();
            let mut start = index + 1;
            for (cursor, value) in chars.iter().enumerate().skip(index) {
                if *value == '{' {
                    depth += 1;
                } else if *value == '}' {
                    depth -= 1;
                    if depth == 0 {
                        close = Some(cursor);
                        break;
                    }
                } else if *value == ',' && depth == 1 {
                    alternatives.push(chars[start..cursor].iter().collect::<String>());
                    start = cursor + 1;
                }
            }
            let Some(close) = close else {
                regex.push_str("\\{");
                index += 1;
                continue;
            };
            alternatives.push(chars[start..close].iter().collect::<String>());
            let expanded: Vec<String> = alternatives
                .iter()
                .map(|item| glob_source_to_regex(item))
                .collect();
            regex.push_str(&format!("(?:{})", expanded.join("|")));
            index = close + 1;
        } else {
            regex.push_str(&escape_regex(&character.to_string()));
            index += 1;
        }
    }
    regex
}

fn glob_to_regex(
    pattern: &str,
    match_descendants: bool,
    case_insensitive: bool,
) -> Option<regex::Regex> {
    let mut normalized = normalize_lock_path(pattern);
    let mut descendants = match_descendants;
    if normalized.ends_with("/**") {
        normalized.truncate(normalized.len() - 3);
        descendants = true;
    }
    let source = format!(
        "^{}{}$",
        glob_source_to_regex(&normalized),
        if descendants { "(?:/.*)?" } else { "" }
    );
    RegexBuilder::new(&source)
        .case_insensitive(case_insensitive)
        .build()
        .ok()
}

type GlobCache = Mutex<HashMap<(String, bool, bool), Option<regex::Regex>>>;

fn compiled_glob(pattern: &str, descendants: bool, case_insensitive: bool) -> Option<regex::Regex> {
    static CACHE: OnceLock<GlobCache> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let key = (pattern.to_owned(), descendants, case_insensitive);
    let mut guard = cache.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(value) = guard.get(&key) {
        return value.clone();
    }
    let value = glob_to_regex(pattern, descendants, case_insensitive);
    if guard.len() >= 4096 {
        guard.clear();
    }
    guard.insert(key, value.clone());
    value
}

fn has_glob(value: &str) -> bool {
    value.contains(['*', '?', '[', ']', '{', '}', '!'])
}

struct AllowedPattern {
    literal: String,
    regex: Option<regex::Regex>,
}

fn is_path_prefix(path: &str, prefix: &str) -> bool {
    path == prefix
        || (path.len() > prefix.len()
            && path.starts_with(prefix)
            && path.as_bytes()[prefix.len()] == b'/')
}

impl AllowedPattern {
    fn matches(&self, candidate: &str) -> bool {
        is_path_prefix(candidate, &self.literal)
            || self
                .regex
                .as_ref()
                .is_some_and(|regex| regex.is_match(candidate))
    }
}

fn build_allowed_patterns(
    allowed_paths: &[String],
    cwd: &str,
    mode: CaseMode,
    literal_patterns: &HashSet<String>,
) -> Vec<AllowedPattern> {
    let mut patterns = Vec::new();
    for allowed in allowed_paths {
        let raw_allowed = allowed.replace('\\', "/").trim_end_matches('/').to_owned();
        let descendants = raw_allowed.ends_with("/**");
        for normalized_allowed in compare_path_candidates(allowed, cwd, mode) {
            let literal_existing = !cwd.is_empty()
                && !normalized_allowed.contains('*')
                && !normalized_allowed.contains('?')
                && literal_patterns.contains(&normalized_allowed);
            let regex = if !has_glob(&normalized_allowed) || literal_existing {
                None
            } else {
                compiled_glob(
                    &normalized_allowed,
                    descendants,
                    mode != CaseMode::Sensitive,
                )
            };
            patterns.push(AllowedPattern {
                literal: normalized_allowed,
                regex,
            });
        }
    }
    patterns
}

fn matches_allowed(file: &str, patterns: &[AllowedPattern], cwd: &str, mode: CaseMode) -> bool {
    let candidates = compare_path_candidates(file, cwd, mode);
    patterns.iter().any(|pattern| {
        candidates
            .iter()
            .any(|candidate| pattern.matches(candidate))
    })
}

fn is_within_any_path(
    file: &str,
    allowed_paths: &[String],
    cwd: &str,
    mode: CaseMode,
    literal_patterns: &HashSet<String>,
) -> bool {
    let patterns = build_allowed_patterns(allowed_paths, cwd, mode, literal_patterns);
    matches_allowed(file, &patterns, cwd, mode)
}

fn unsafe_changed_files(
    changed_files: &[String],
    allowed_paths: &[String],
    cwd: &str,
    mode: CaseMode,
    literal_patterns: &HashSet<String>,
) -> Vec<String> {
    if allowed_paths.is_empty() {
        return changed_files.to_vec();
    }
    let patterns = build_allowed_patterns(allowed_paths, cwd, mode, literal_patterns);
    changed_files
        .iter()
        .filter(|file| !matches_allowed(file, &patterns, cwd, mode))
        .cloned()
        .collect()
}

fn merge_path_lists(values: &[&[String]], cwd: &str, mode: CaseMode) -> Vec<String> {
    let mut list = Vec::new();
    for value in values {
        list.extend(value.iter().cloned());
    }
    normalize_lock_path_list(&list, cwd, mode)
}

fn serial_static_prefix(pattern: &str) -> String {
    let normalized = normalize_lock_path(pattern);
    let wildcard = normalized.find(['*', '?', '[', ']', '{', '}', '!']);
    let prefix = wildcard.map_or(normalized.as_str(), |index| &normalized[..index]);
    let prefix = match prefix.rfind('/') {
        Some(index) => &prefix[..index],
        None => prefix,
    };
    normalize_lock_path(prefix)
}

struct SerialPattern {
    label: String,
    normalized: String,
    regex: Option<regex::Regex>,
    static_prefix: String,
    ambiguous: bool,
    glob: bool,
    cwd_aware: bool,
}

impl SerialPattern {
    fn matches(&self, normalized_candidate: &str) -> bool {
        if normalized_candidate.is_empty() || self.normalized.is_empty() {
            return false;
        }
        if self.cwd_aware {
            if !self.ambiguous {
                return overlaps_normalized(normalized_candidate, &self.normalized);
            }
            if is_path_prefix(normalized_candidate, &self.normalized) {
                return true;
            }
        }
        if self
            .regex
            .as_ref()
            .is_some_and(|regex| regex.is_match(normalized_candidate))
        {
            return true;
        }
        if self.normalized.contains("**")
            && !self.static_prefix.is_empty()
            && overlaps_normalized(normalized_candidate, &self.static_prefix)
        {
            return true;
        }
        if !self.glob {
            return overlaps_normalized(normalized_candidate, &self.normalized);
        }
        false
    }
}

fn overlaps_normalized(left: &str, right: &str) -> bool {
    left == REPOSITORY_SCOPE_LOCK_PATH
        || right == REPOSITORY_SCOPE_LOCK_PATH
        || is_path_prefix(left, right)
        || is_path_prefix(right, left)
}

fn build_serial_patterns(
    patterns: &[String],
    cwd: &str,
    mode: CaseMode,
    literal_patterns: &HashSet<String>,
) -> Vec<SerialPattern> {
    patterns
        .iter()
        .filter_map(|pattern| {
            let normalized = if cwd.is_empty() {
                normalize_lock_path(pattern)
            } else {
                normalize_lock_path_for_cwd(pattern, cwd, mode)
            };
            if normalized.is_empty() {
                return None;
            }
            let ambiguous = has_glob(&normalized) && !literal_patterns.contains(&normalized);
            let static_prefix = if cwd.is_empty() {
                serial_static_prefix(&normalized)
            } else {
                normalize_lock_path_for_cwd(&serial_static_prefix(&normalized), cwd, mode)
            };
            Some(SerialPattern {
                label: pattern.clone(),
                regex: compiled_glob(&normalized, false, mode != CaseMode::Sensitive),
                normalized,
                static_prefix,
                ambiguous,
                glob: has_glob(pattern),
                cwd_aware: !cwd.is_empty(),
            })
        })
        .collect()
}

fn find_serial_only_matches(
    paths: &[String],
    serial_paths: &[String],
    cwd: &str,
    mode: CaseMode,
    literal_patterns: &HashSet<String>,
) -> Vec<String> {
    let defaults: Vec<String> = SERIAL_ONLY_PATHS
        .iter()
        .map(|value| (*value).to_owned())
        .collect();
    // Labels keep the caller's spelling, as the JavaScript loop does; matching itself
    // normalizes both sides for the workspace case mode.
    let patterns = merge_path_lists(&[&defaults, serial_paths], "", CaseMode::Sensitive);
    let matchers = build_serial_patterns(&patterns, cwd, mode, literal_patterns);
    let candidates = normalize_lock_path_list(paths, "", CaseMode::Sensitive);
    let mut matches = Vec::new();
    let mut seen = HashSet::new();
    for candidate in candidates {
        let normalized_candidate = if cwd.is_empty() {
            normalize_lock_path(&candidate)
        } else {
            normalize_lock_path_for_cwd(&candidate, cwd, mode)
        };
        for pattern in &matchers {
            if pattern.matches(&normalized_candidate) {
                let label = format!("{candidate} ({})", pattern.label);
                if seen.insert(label.clone()) {
                    matches.push(label);
                }
            }
        }
    }
    matches
}

fn assess_group(
    changed_files: &[String],
    plans: &[PathPlan],
    cwd: &str,
    mode: CaseMode,
    literal_patterns: &HashSet<String>,
) -> Value {
    let write_plans: Vec<&PathPlan> = plans
        .iter()
        .filter(|plan| plan.lock_type == "write")
        .collect();
    let allowed: Vec<String> = write_plans
        .iter()
        .flat_map(|plan| plan.allowed_edits.iter().cloned())
        .collect();
    let forbidden: Vec<String> = plans
        .iter()
        .flat_map(|plan| {
            plan.forbidden_edits
                .iter()
                .chain(plan.shared_files.iter())
                .cloned()
        })
        .collect();
    let serial_paths: Vec<String> = plans
        .iter()
        .flat_map(|plan| plan.serial_only.iter().cloned())
        .collect();
    let allowed_patterns = build_allowed_patterns(&allowed, cwd, mode, literal_patterns);
    let forbidden_patterns = build_allowed_patterns(&forbidden, cwd, mode, literal_patterns);
    let shared: Vec<String> = plans
        .iter()
        .flat_map(|plan| plan.shared_files.iter().cloned())
        .collect();
    let shared_patterns = build_allowed_patterns(&shared, cwd, mode, literal_patterns);
    let outside = if write_plans.is_empty() {
        changed_files.to_vec()
    } else {
        changed_files
            .iter()
            .filter(|file| !matches_allowed(file, &allowed_patterns, cwd, mode))
            .cloned()
            .collect()
    };
    let forbidden_files: Vec<String> = changed_files
        .iter()
        .filter(|file| matches_allowed(file, &forbidden_patterns, cwd, mode))
        .cloned()
        .collect();
    let shared_files: Vec<String> = changed_files
        .iter()
        .filter(|file| matches_allowed(file, &shared_patterns, cwd, mode))
        .cloned()
        .collect();
    let serial_only_matches =
        find_serial_only_matches(changed_files, &serial_paths, cwd, mode, literal_patterns);
    let mut disallowed = outside.clone();
    disallowed.extend(forbidden_files.clone());
    disallowed.extend(serial_only_matches.clone());
    json!({
        "ok": true,
        "outsideWriteScope": outside,
        "forbiddenFiles": forbidden_files,
        "sharedFiles": shared_files,
        "serialOnlyMatches": serial_only_matches,
        "disallowedFiles": normalize_lock_path_list(&disallowed, "", CaseMode::Sensitive),
    })
}

/// Assess a post-run group without going through the JSON request envelope.
pub fn assess_paths(
    changed_files: &[String],
    plans: &[PathPlan],
    cwd: &str,
    case_mode_value: &str,
    literal_patterns: &[String],
) -> Value {
    let mode = parse_case_mode(case_mode_value);
    assess_group(
        changed_files,
        plans,
        cwd,
        mode,
        &normalize_patterns(literal_patterns, cwd, mode),
    )
}

fn normalize_scope_mode(mode: &str) -> String {
    let raw = mode.trim().to_lowercase().replace(['-', ' '], "_");
    match raw.as_str() {
        "" => String::new(),
        "readonly" | "read_only" => "read".into(),
        "read" | "write" => raw,
        _ => raw,
    }
}

fn value_bool(object: &Map<String, Value>, key: &str, default: bool) -> bool {
    object.get(key).and_then(Value::as_bool).unwrap_or(default)
}

fn value_string(object: &Map<String, Value>, key: &str) -> String {
    object
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_owned()
}

fn normalize_contract(contract: &Value, cwd: &str, mode: CaseMode) -> Value {
    let Some(raw) = contract.as_object() else {
        return Value::Null;
    };
    let mut output = raw.clone();
    let scope = raw.get("scope").and_then(Value::as_object);
    let scope_list = |key: &str| -> Vec<String> {
        let mut values = Vec::new();
        if let Some(scope) = scope {
            values.extend(normalize_list_value(scope.get(key).unwrap_or(&Value::Null)));
        }
        values.extend(normalize_list_value(raw.get(key).unwrap_or(&Value::Null)));
        normalize_lock_path_list(&values, cwd, mode)
    };
    let read = scope_list("read");
    let write = scope_list("write");
    let forbidden = scope_list("forbidden");
    let allowed_edits =
        normalize_lock_path_list_value(raw.get("allowedEdits").unwrap_or(&Value::Null), cwd, mode);
    let shared =
        normalize_lock_path_list_value(raw.get("shared").unwrap_or(&Value::Null), cwd, mode);
    let serial_only =
        normalize_lock_path_list_value(raw.get("serialOnly").unwrap_or(&Value::Null), cwd, mode);
    let mut normalized_mode = normalize_scope_mode(&value_string(raw, "mode"));
    if normalized_mode.is_empty() {
        normalized_mode = if write.is_empty() {
            "read".into()
        } else {
            "write".into()
        };
    }
    let validation = raw.get("validation").and_then(Value::as_object);
    let timeout_policy = raw.get("timeoutPolicy").and_then(Value::as_object);
    let timeout_ms = raw
        .get("timeoutMs")
        .cloned()
        .or_else(|| timeout_policy.and_then(|value| value.get("timeoutMs").cloned()));
    output.insert("agent".into(), Value::String(value_string(raw, "agent")));
    output.insert("role".into(), Value::String(value_string(raw, "role")));
    output.insert("mode".into(), Value::String(normalized_mode));
    output.insert(
        "scope".into(),
        json!({ "read": read, "write": write, "forbidden": forbidden }),
    );
    output.insert("allowedEdits".into(), json!(allowed_edits));
    output.insert("shared".into(), json!(shared));
    output.insert("serialOnly".into(), json!(serial_only));
    output.insert(
        "validationCommand".into(),
        Value::String(value_string(raw, "validationCommand")),
    );
    output.insert("validation".into(), json!({
        "changedFilesMustBeWithinWriteScope": validation.is_none_or(|value| value_bool(value, "changedFilesMustBeWithinWriteScope", true)),
        "forbiddenFilesMustNotChange": validation.is_none_or(|value| value_bool(value, "forbiddenFilesMustNotChange", true)),
        "readOnlyMustNotChangeFiles": validation.is_none_or(|value| value_bool(value, "readOnlyMustNotChangeFiles", true)),
    }));
    output.insert("timeoutMs".into(), timeout_ms.unwrap_or(Value::Null));
    output.insert("timeoutPolicy".into(), json!({
        "readOnlyTimeoutMs": timeout_policy.and_then(|value| value.get("readOnlyTimeoutMs").cloned()).unwrap_or(Value::Null),
        "writeTimeoutMs": timeout_policy.and_then(|value| value.get("writeTimeoutMs").cloned()).unwrap_or(Value::Null),
    }));
    let actions: Vec<String> = unique_list(&normalize_list_value(
        raw.get("actions").unwrap_or(&Value::Null),
    ));
    output.insert("actions".into(), json!(actions));
    Value::Object(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn normalize(values: &[&str]) -> Vec<String> {
        normalize_lock_path_list(
            &values
                .iter()
                .map(|value| (*value).to_owned())
                .collect::<Vec<_>>(),
            "",
            CaseMode::Sensitive,
        )
    }

    #[test]
    fn lock_paths_collapse_and_keep_important_boundaries() {
        assert_eq!(normalize_lock_path("src\\\\app//lib.js"), "src/app/lib.js");
        assert_eq!(normalize_lock_path("./src/./lib.js/"), "src/lib.js");
        assert_eq!(normalize_lock_path("src/**"), "src");
        assert_eq!(normalize_lock_path("src/*"), "src/*");
        assert_eq!(normalize_lock_path("**/secrets/**"), "**/secrets/**");
        assert_eq!(normalize_lock_path("/"), "/");
        assert_eq!(normalize_lock_path("."), ".");
        assert_eq!(normalize_lock_path("C:\\\\"), "C:");
        assert_eq!(
            normalize(&["src\\a.js", "src/a.js", "src//b.js"]),
            ["src/a.js", "src/b.js"]
        );
    }

    #[test]
    fn globs_match_descendants_and_literal_spellings() {
        assert!(
            glob_to_regex("**/.env", false, false)
                .unwrap()
                .is_match("deep/.env")
        );
        assert!(
            glob_to_regex("app/[slug]/page.tsx", false, false)
                .unwrap()
                .is_match("app/s/page.tsx")
        );
        assert!(
            !glob_to_regex("app/[!x]/page.tsx", false, false)
                .unwrap()
                .is_match("app/x/page.tsx")
        );
        assert!(
            glob_to_regex("config/{prod,staging}.json", false, false)
                .unwrap()
                .is_match("config/prod.json")
        );
        assert!(
            glob_to_regex("**/secrets/**", false, false)
                .unwrap()
                .is_match("a/b/secrets/key.txt")
        );
    }

    #[test]
    fn allowed_paths_respect_literal_patterns_and_descendants() {
        let patterns = HashSet::new();
        assert!(is_within_any_path(
            "src/a.txt",
            &["src".into()],
            "",
            CaseMode::Sensitive,
            &patterns
        ));
        assert!(is_within_any_path(
            "src/a.txt",
            &["src/**".into()],
            "",
            CaseMode::Sensitive,
            &patterns
        ));
        assert!(is_within_any_path(
            "src/a.txt",
            &["src/*".into()],
            "C:/repo",
            CaseMode::Sensitive,
            &patterns
        ));
        assert!(!is_within_any_path(
            "src/deep/a.txt",
            &["src/*".into()],
            "C:/repo",
            CaseMode::Sensitive,
            &patterns
        ));
        let literal: HashSet<String> = ["app/[slug]".to_owned()].into_iter().collect();
        assert!(is_within_any_path(
            "app/[slug]/page.tsx",
            &["app/[slug]".into()],
            "C:/repo",
            CaseMode::Sensitive,
            &literal
        ));
        assert!(!is_within_any_path(
            "app/s/page.tsx",
            &["app/[slug]".into()],
            "C:/repo",
            CaseMode::Sensitive,
            &literal
        ));
    }

    #[test]
    fn overlaps_and_serial_matches_cover_globs_and_special_files() {
        assert!(
            overlaps(
                &["src".into()],
                &["src/a.txt".into()],
                "",
                CaseMode::Sensitive
            )
            .is_some()
        );
        assert!(
            overlaps(
                &["src/a.txt".into()],
                &["src/b.txt".into()],
                "",
                CaseMode::Sensitive
            )
            .is_none()
        );
        let matches = find_serial_only_matches(
            &["package.json".into(), "src/a.txt".into()],
            &[],
            "",
            CaseMode::Sensitive,
            &HashSet::new(),
        );
        assert_eq!(matches, ["package.json (package.json)"]);
    }

    #[test]
    fn contract_normalization_merges_scope_and_top_level_paths() {
        let contract = json!({
            "agent": " builder ",
            "mode": "write",
            "scope": { "read": ["src\\\\a.js"], "write": ["src/b.js"] },
            "read": ["src/c.js"],
            "allowedEdits": ["./src/d.js"],
            "serialOnly": ["package.json"],
            "validation": { "readOnlyMustNotChangeFiles": false }
        });
        let normalized = normalize_contract(&contract, "", CaseMode::Sensitive);
        assert_eq!(normalized["scope"]["read"], json!(["src/a.js", "src/c.js"]));
        assert_eq!(normalized["scope"]["write"], json!(["src/b.js"]));
        assert_eq!(normalized["allowedEdits"], json!(["src/d.js"]));
        assert_eq!(normalized["mode"], "write");
        assert_eq!(
            normalized["validation"]["readOnlyMustNotChangeFiles"],
            false
        );
        assert_eq!(
            normalized["validation"]["forbiddenFilesMustNotChange"],
            true
        );
    }

    #[test]
    fn group_assessment_reports_outside_forbidden_and_serial_files() {
        let plans = vec![PathPlan {
            lock_type: "write".into(),
            allowed_edits: vec!["src".into()],
            forbidden_edits: vec![".env".into()],
            shared_files: vec![],
            serial_only: vec![],
        }];
        let outcome = assess_group(
            &["src/a.txt".into(), "docs/b.txt".into(), ".env".into()],
            &plans,
            "",
            CaseMode::Sensitive,
            &HashSet::new(),
        );
        assert_eq!(outcome["outsideWriteScope"], json!(["docs/b.txt", ".env"]));
        assert_eq!(outcome["forbiddenFiles"], json!([".env"]));
        assert_eq!(
            outcome["disallowedFiles"],
            json!(["docs/b.txt", ".env", ".env (.env)"])
        );
    }

    fn dispatch(value: Value) -> Value {
        handle(serde_json::from_value(value).unwrap())
    }

    #[test]
    fn request_dispatch_covers_every_operation() {
        assert_eq!(
            dispatch(json!({ "operation": "normalizePaths", "values": "src\\\\a.js" }))["paths"],
            json!(["src/a.js"])
        );
        assert_eq!(
            dispatch(json!({
                "operation": "normalizeContract",
                "contract": { "mode": "readonly", "scope": { "read": ["src"] } }
            }))["contract"]["mode"],
            "read"
        );
        assert_eq!(
            dispatch(json!({
                "operation": "isWithinAnyPath", "file": "src/a.txt", "allowedPaths": ["src"]
            }))["within"],
            true
        );
        assert_eq!(
            dispatch(json!({
                "operation": "unsafeChangedFiles", "changedFiles": ["src/a.txt", "docs/b.txt"],
                "allowedPaths": ["src"]
            }))["files"],
            json!(["docs/b.txt"])
        );
        assert_eq!(
            dispatch(json!({
                "operation": "findSerialOnlyMatches", "paths": ["package.json"]
            }))["matches"],
            json!(["package.json (package.json)"])
        );
        assert_eq!(
            dispatch(json!({
                "operation": "overlaps", "pathsA": ["src"], "pathsB": ["src/a.txt"]
            }))["overlap"],
            json!(["src", "src/a.txt"])
        );
        assert_eq!(
            dispatch(json!({
                "operation": "assessGroup", "changedFiles": ["src/a.txt"],
                "plans": [{ "lockType": "write", "allowedEdits": ["src"] }]
            }))["outsideWriteScope"],
            json!([])
        );
    }

    #[test]
    fn list_case_and_path_helpers_cover_edges() {
        assert!(normalize_list_value(&Value::Null).is_empty());
        assert_eq!(
            normalize_list_value(&json!(["a", "", 1, true, null, "b"])),
            ["a", "b"]
        );
        assert_eq!(normalize_list_value(&json!("a")), ["a"]);
        assert_eq!(normalize_list_value(&json!(3)), ["3"]);
        assert_eq!(normalize_list_value(&json!(true)), ["true"]);
        assert!(normalize_list_value(&json!({"a":1})).is_empty());
        assert_eq!(
            unique_list(&[" a ".into(), "a".into(), "".into(), "b".into()]),
            ["a", "b"]
        );
        assert_eq!(normalize_fs_case("AbC", CaseMode::Sensitive), "AbC");
        assert_eq!(normalize_fs_case("AbC", CaseMode::Insensitive), "abc");
        assert_eq!(parse_case_mode("sensitive"), CaseMode::Sensitive);
        assert_eq!(parse_case_mode(""), CaseMode::Insensitive);

        assert_eq!(normalize_lock_path("\\server\\share\\a"), "/server/share/a");
        assert_eq!(normalize_lock_path("C:\\"), "C:");
        assert_eq!(normalize_lock_path("src/./a"), "src/a");
        assert_eq!(normalize_lock_path("src/../a"), "src/../a");
        assert_eq!(normalize_lock_path("./"), "");
        assert_eq!(normalize_lock_path("//"), "/");
        assert_eq!(normalize_lock_path("src/**/"), "src");
        assert!(has_parent_traversal_segment("a\\..\\b"));
        assert!(has_parent_traversal_segment("a/../b"));
        assert!(!has_parent_traversal_segment("a/b"));
        assert!(is_absolute_path_like("C:\\a"));
        assert!(is_absolute_path_like("\\\\server\\share"));
        assert!(is_absolute_path_like("/a"));
        assert!(!is_absolute_path_like("a/b"));
        assert_eq!(
            relative_lexical(Path::new("C:/repo/src"), Path::new("C:/repo")),
            "src"
        );
        assert_eq!(
            relative_lexical(Path::new("C:/repo"), Path::new("C:/repo")),
            "."
        );
        assert_eq!(
            relative_lexical(Path::new("C:/other"), Path::new("C:/repo")),
            "../other"
        );
        assert_eq!(
            normalize_lock_path_for_cwd("src/a", "", CaseMode::Sensitive),
            "src/a"
        );
        assert_eq!(
            normalize_lock_path_for_cwd("..", "C:/repo", CaseMode::Sensitive),
            ".."
        );
        let (root, absolute) = if cfg!(windows) {
            ("C:/repo", "C:/repo/src/a")
        } else {
            ("/repo", "/repo/src/a")
        };
        assert_eq!(
            normalize_lock_path_for_cwd(absolute, root, CaseMode::Sensitive),
            "src/a"
        );
        assert_eq!(
            normalize_lock_path_for_cwd("D:/other", "C:/repo", CaseMode::Sensitive),
            "D:/other"
        );
        let drive_relative =
            normalize_lock_path_for_cwd("C:relative", "C:/repo", CaseMode::Sensitive);
        assert_eq!(drive_relative, "C:relative");
        assert!(compare_path_candidates("", "", CaseMode::Sensitive).is_empty());
        assert!(is_path_prefix("src/a", "src"));
        assert!(!is_path_prefix("src2", "src"));
        assert!(!is_path_prefix("src", "src/a"));
        assert!(overlaps_normalized(".", "anything"));
        assert!(overlaps_normalized("src/a", "src"));
    }

    #[test]
    fn glob_edges_cover_classes_braces_and_cache() {
        assert!(glob_to_regex("a?c", false, false).unwrap().is_match("abc"));
        assert!(!glob_to_regex("a?c", false, false).unwrap().is_match("a/c"));
        assert!(
            glob_to_regex("[!a]bc", false, false)
                .unwrap()
                .is_match("xbc")
        );
        assert!(
            glob_to_regex("[^a]bc", false, false)
                .unwrap()
                .is_match("xbc")
        );
        assert!(glob_to_regex("[]", false, false).is_some());
        assert!(glob_to_regex("a[b", false, false).unwrap().is_match("a[b"));
        assert!(
            glob_to_regex("a{b,c}", false, false)
                .unwrap()
                .is_match("ab")
        );
        assert!(glob_to_regex("a{", false, false).unwrap().is_match("a{"));
        assert!(
            glob_to_regex("a+b.c", false, false)
                .unwrap()
                .is_match("a+b.c")
        );
        assert!(
            glob_to_regex("**/secrets", false, true)
                .unwrap()
                .is_match("a/SECRETS")
        );
        assert!(compiled_glob("**/cache/**", false, false).is_some());
        assert!(compiled_glob("**/cache/**", false, false).is_some());
        assert_eq!(serial_static_prefix("src/pkg-1/**"), "src");
        assert_eq!(serial_static_prefix("package.json"), "package.json");
        assert_eq!(serial_static_prefix("*.json"), "");
    }

    #[test]
    fn serial_rules_cover_literal_ambiguous_and_duplicate_labels() {
        let literal: HashSet<String> = ["app/[slug]".to_owned()].into_iter().collect();
        let plans = build_serial_patterns(
            &["app/[slug]".into(), "src/**".into(), "package.json".into()],
            "C:/repo",
            CaseMode::Sensitive,
            &literal,
        );
        assert!(!plans[0].ambiguous);
        assert!(plans[1].matches("src/deep/a.txt"));
        assert!(plans[2].matches("package.json"));
        let matches = find_serial_only_matches(
            &[
                "package.json".into(),
                "package.json".into(),
                "app/[slug]/x".into(),
            ],
            &["app/[slug]".into()],
            "C:/repo",
            CaseMode::Sensitive,
            &literal,
        );
        assert!(matches.contains(&"package.json (package.json)".to_owned()));
        assert!(matches.contains(&"app/[slug]/x (app/[slug])".to_owned()));
        assert_eq!(
            find_serial_only_matches(&[], &[], "", CaseMode::Sensitive, &HashSet::new()),
            Vec::<String>::new()
        );
        assert!(
            find_serial_only_matches(
                &["src/a".into()],
                &["src/b".into()],
                "",
                CaseMode::Sensitive,
                &HashSet::new()
            )
            .is_empty()
        );
    }

    #[test]
    fn group_assessment_covers_read_only_shared_and_empty_inputs() {
        let read_only = vec![PathPlan {
            lock_type: "read".into(),
            allowed_edits: vec![],
            forbidden_edits: vec!["private".into()],
            shared_files: vec!["package.json".into()],
            serial_only: vec![],
        }];
        let outcome = assess_group(
            &[
                "src/a.txt".into(),
                "private/x".into(),
                "package.json".into(),
                "README.md".into(),
            ],
            &read_only,
            "",
            CaseMode::Sensitive,
            &HashSet::new(),
        );
        assert_eq!(
            outcome["outsideWriteScope"],
            json!(["src/a.txt", "private/x", "package.json", "README.md"])
        );
        assert_eq!(
            outcome["forbiddenFiles"],
            json!(["private/x", "package.json"])
        );
        assert_eq!(outcome["sharedFiles"], json!(["package.json"]));
        let empty = assess_group(&[], &[], "", CaseMode::Sensitive, &HashSet::new());
        assert_eq!(empty["disallowedFiles"], json!([]));
    }

    #[test]
    fn contract_normalization_covers_defaults_and_partial_inputs() {
        assert_eq!(
            normalize_contract(&json!(null), "", CaseMode::Sensitive),
            Value::Null
        );
        let write = normalize_contract(
            &json!({ "scope": { "write": ["src"] } }),
            "",
            CaseMode::Sensitive,
        );
        assert_eq!(write["mode"], "write");
        let read = normalize_contract(&json!({}), "", CaseMode::Sensitive);
        assert_eq!(read["mode"], "read");
        assert_eq!(
            read["validation"]["changedFilesMustBeWithinWriteScope"],
            true
        );
        let mapped = normalize_contract(&json!({ "mode": "read only" }), "", CaseMode::Sensitive);
        assert_eq!(mapped["mode"], "read");
        let actions = normalize_contract(
            &json!({ "actions": [" build ", "build", "", "review"] }),
            "",
            CaseMode::Sensitive,
        );
        assert_eq!(actions["actions"], json!(["build", "review"]));
        let timeout = normalize_contract(
            &json!({ "timeoutPolicy": { "timeoutMs": 22, "readOnlyTimeoutMs": 1 } }),
            "",
            CaseMode::Sensitive,
        );
        assert_eq!(timeout["timeoutMs"], 22);
        assert_eq!(timeout["timeoutPolicy"]["readOnlyTimeoutMs"], 1);
        assert_eq!(timeout["timeoutPolicy"]["writeTimeoutMs"], Value::Null);
    }

    #[test]
    fn deep_path_and_glob_edges() {
        assert_eq!(normalize_lock_path("."), ".");
        assert_eq!(
            normalize_lock_path_list(&["Src/A".into()], "C:/repo", CaseMode::Insensitive),
            ["src/a"]
        );
        let patterns = normalize_patterns(
            &["Src/A".into(), "".into()],
            "C:/repo",
            CaseMode::Insensitive,
        );
        assert!(patterns.contains("src/a"));
        assert_eq!(
            normalize_components(Path::new("a/./b/../c")),
            PathBuf::from("a/c")
        );
        assert_eq!(
            relative_lexical(Path::new("C:/repo/a/b"), Path::new("C:/repo/a")),
            "b"
        );
        assert_eq!(
            relative_lexical(Path::new("C:/repo/a/b"), Path::new("C:/repo/c")),
            "../a/b"
        );
        if cfg!(windows) {
            assert_eq!(
                normalize_lock_path_for_cwd("/", "C:/repo", CaseMode::Sensitive),
                "/"
            );
        }
        assert!(
            overlaps(
                &["Src/A".into()],
                &["src/a".into()],
                "C:/repo",
                CaseMode::Insensitive
            )
            .is_some()
        );
        assert!(
            glob_to_regex("a/**b", false, false)
                .unwrap()
                .is_match("a/xb")
        );
        assert!(
            glob_to_regex("a/**/b", false, false)
                .unwrap()
                .is_match("a/b")
        );
        assert!(glob_to_regex("[a\\]b]", false, false).is_some());
        assert!(glob_to_regex("[!/]", false, false).is_some());
        assert!(
            glob_to_regex("{a,{b,c}}", false, false)
                .unwrap()
                .is_match("a")
        );
        assert!(
            glob_to_regex("{a,{b,c}}", false, false)
                .unwrap()
                .is_match("c")
        );
        assert!(glob_to_regex("{}", false, false).unwrap().is_match(""));
    }
}
