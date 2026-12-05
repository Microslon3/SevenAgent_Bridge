//! Patch line gate: report added lines that introduce a credential shape.

use crate::patterns::{compile, LIKELY, PRIVATE_KEY_HEADER};
use crate::RedactionError;
use fancy_regex::Regex;
use std::sync::LazyLock;

const KEY_BODY_MIN_CHARS: usize = 40;
const KEY_BODY_LOOKAHEAD_LINES: usize = 64;

static KEY_BODY_LINE: LazyLock<Regex> = LazyLock::new(|| {
    compile(r#"^\+[ \t]*["'`]?([A-Za-z0-9+/=]+)(?:\\{1,8}[rn])*["'`]?[ \t]*[,;+]?[ \t]*$"#)
        .expect("key body line regex")
});
static KEY_BODY_SKIPPED_LINE: LazyLock<Regex> = LazyLock::new(|| {
    compile(r"^\+[ \t]*(?:(?:Proc-Type|DEK-Info):.*)?$").expect("skipped line regex")
});
static FILE_HEADER: LazyLock<Regex> =
    LazyLock::new(|| compile(r"^\+\+\+ (?:b/|/dev/null)").expect("file header regex"));

fn is_base64(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'=')
}

fn inline_key_body_chars(line: &str, from: usize) -> usize {
    let bytes = line.as_bytes();
    let mut position = from.min(bytes.len());
    let mut chars = 0;
    loop {
        loop {
            let mut run = 0;
            while position + run < bytes.len() && bytes[position + run] == b'\\' && run < 8 {
                run += 1;
            }
            if run > 0
                && position + run < bytes.len()
                && matches!(bytes[position + run], b'r' | b'n')
            {
                position += run + 1;
            } else {
                break;
            }
        }
        let start = position;
        while position < bytes.len() && is_base64(bytes[position]) {
            position += 1;
        }
        if position == start {
            return chars;
        }
        chars += position - start;
    }
}

fn patch_key_body_chars(lines: &[&str], index: usize) -> usize {
    let Some(header) = PRIVATE_KEY_HEADER.find(lines[index]).ok().flatten() else {
        return 0;
    };
    let mut chars = inline_key_body_chars(lines[index], header.end());
    let last = lines.len().saturating_sub(1).min(index + KEY_BODY_LOOKAHEAD_LINES);
    let mut next = index + 1;
    while chars < KEY_BODY_MIN_CHARS && next <= last {
        if !KEY_BODY_SKIPPED_LINE.is_match(lines[next]).unwrap_or(false) {
            let Some(body) = KEY_BODY_LINE.captures(lines[next]).ok().flatten() else {
                break;
            };
            chars += body.get(1).map(|value| value.as_str().len()).unwrap_or(0);
        }
        next += 1;
    }
    chars
}

fn split_lines(text: &str) -> Vec<&str> {
    text.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect()
}

pub fn patch_likely_secret_lines(patch_text: &str) -> Result<Vec<usize>, RedactionError> {
    let lines = split_lines(patch_text);
    let mut hits = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        if !line.starts_with('+') || FILE_HEADER.is_match(line).unwrap_or(false) {
            continue;
        }
        if PRIVATE_KEY_HEADER.is_match(line).unwrap_or(false) {
            if patch_key_body_chars(&lines, index) >= KEY_BODY_MIN_CHARS {
                hits.push(index + 1);
            }
            continue;
        }
        let lowercase = line.to_ascii_lowercase();
        for rule in LIKELY.iter() {
            if rule.applies(line, &lowercase) && rule.regex.is_match(line).map_err(|_| RedactionError)? {
                hits.push(index + 1);
                break;
            }
        }
    }
    Ok(hits)
}
