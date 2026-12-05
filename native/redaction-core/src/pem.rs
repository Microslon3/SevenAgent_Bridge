//! Private-key block scanning. The block is cut in one forward pass so a
//! truncated answer with many BEGIN lines stays linear.

use crate::patterns::compile;
use fancy_regex::Regex;
use std::sync::LazyLock;

static BEGIN: LazyLock<Regex> = LazyLock::new(|| {
    compile(r"(?i)-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----").expect("BEGIN regex")
});
static END: LazyLock<Regex> = LazyLock::new(|| {
    compile(r"(?i)-----END [A-Z ]{0,40}PRIVATE KEY-----").expect("END regex")
});

fn is_base64(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'=')
}

fn find_from(regex: &Regex, text: &str, from: usize) -> Option<(usize, usize)> {
    let found = regex.find(&text[from..]).ok().flatten()?;
    Some((from + found.start(), from + found.end()))
}

fn pem_body_end(text: &str, from: usize) -> usize {
    let bytes = text.as_bytes();
    let mut end = from;
    loop {
        let mut position = end;
        loop {
            if position >= bytes.len() {
                break;
            }
            match bytes[position] {
                b' ' | b'\t' | b'\r' | b'\n' => position += 1,
                b'\\' => {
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
                _ => break,
            }
        }
        let start = position;
        while position < bytes.len() && is_base64(bytes[position]) {
            position += 1;
        }
        if position - start < 16 {
            return end;
        }
        end = position;
    }
}

pub fn redact_private_key_blocks(text: &str) -> String {
    let mut output = String::with_capacity(text.len());
    let mut cursor = 0;
    let mut search = 0;
    let mut end_search_exhausted = false;
    while let Some((begin_start, begin_end)) = find_from(&BEGIN, text, search) {
        let block_end = if end_search_exhausted {
            pem_body_end(text, begin_end)
        } else if let Some((_, end)) = find_from(&END, text, begin_end) {
            end
        } else {
            end_search_exhausted = true;
            pem_body_end(text, begin_end)
        };
        output.push_str(&text[cursor..begin_start]);
        output.push_str("[private key redacted]");
        cursor = block_end;
        search = cursor;
    }
    output.push_str(&text[cursor..]);
    output
}
