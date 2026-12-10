//! Secret-shape detection and replacement shared by the wasm and native builds.
//!
//! fancy-regex is needed for the lookaround and backreference rules. It can
//! hit its backtrack limit on multi-megabyte adversarial text, so every rule
//! has a cheap literal prefilter and replacement returns an error instead of
//! panicking. The Node caller falls back to the linear JavaScript rules when
//! the native pass cannot complete.

use crate::RedactionError;
use fancy_regex::Regex;
use std::sync::LazyLock;

/// JavaScript `\b` is ASCII-only. fancy-regex rejects `(?-u:\b)`, so the
/// end-side equivalent is an explicit word/non-word transition.
const END: &str = r"(?:(?<=[A-Za-z0-9_])(?![A-Za-z0-9_])|(?<=[^A-Za-z0-9_])(?=[A-Za-z0-9_]))";

pub(crate) fn compile(pattern: &str) -> Result<Regex, Box<fancy_regex::Error>> {
    Regex::new(pattern).map_err(Box::new)
}

pub struct Rule {
    pub regex: Regex,
    needles: &'static [&'static str],
    ignore_case: bool,
}

impl Rule {
    fn new(pattern: &str, needles: &'static [&'static str], ignore_case: bool) -> Self {
        Self {
            regex: compile(&pattern.replace("$END", END)).expect("redaction rule regex"),
            needles,
            ignore_case,
        }
    }

    pub(crate) fn applies(&self, text: &str, lowercase: &str) -> bool {
        if self.needles.is_empty() {
            return true;
        }
        if self.ignore_case {
            self.needles.iter().any(|needle| lowercase.contains(needle))
        } else {
            self.needles.iter().any(|needle| text.contains(needle))
        }
    }
}

pub enum Replacement {
    Marker(&'static str),
    Group1Space(&'static str),
    Group1(&'static str),
    Group1At(&'static str),
}

pub static PRIVATE_KEY_HEADER: LazyLock<Regex> = LazyLock::new(|| {
    compile(r"-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----").expect("private key header regex")
});

/// Shapes that are credentials by construction. Used by the patch gate and by
/// both redactors.
pub static LIKELY: LazyLock<Vec<Rule>> = LazyLock::new(|| {
    vec![
        Rule::new(r"(?i)(?<![A-Za-z0-9_])Bearer\s+[A-Za-z0-9._~+/\-]{20,4096}=*", &["bearer"], true),
        Rule::new(r"(?i)(?<![A-Za-z0-9_])Basic\s+(?=[A-Za-z0-9+/]{0,512}[0-9])[A-Za-z0-9+/]{12,4096}={0,2}(?![A-Za-z0-9+/=])", &["basic"], true),
        Rule::new(r"(?<![A-Za-z0-9._-])(?:ya29\.[A-Za-z0-9._-]{20,4096}|1//0[A-Za-z0-9._-]{20,4096})", &["ya29.", "1//0"], false),
        Rule::new(r"(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,4096}(?![A-Za-z0-9_-])", &["eyJ"], false),
        Rule::new(r"(?<![A-Za-z0-9_-])(?:sk|rk|pk)-(?=[A-Za-z0-9_-]{0,256}[0-9])[A-Za-z0-9_-]{20,256}(?![A-Za-z0-9_-])", &["sk-", "rk-", "pk-"], false),
        Rule::new(r"(?<![A-Za-z0-9_])(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,256}(?![A-Za-z0-9])", &["sk_live_", "sk_test_", "rk_live_", "rk_test_", "pk_live_", "pk_test_"], false),
        Rule::new(r"(?<![A-Za-z0-9-])xox[baprs]-[A-Za-z0-9-]{10,512}(?![A-Za-z0-9-])", &["xoxb-", "xoxa-", "xoxp-", "xoxr-", "xoxs-"], false),
        Rule::new(r"(?<![A-Za-z0-9_])(?:gh[pousr]_|github_pat_)[_A-Za-z0-9]{20,512}(?![A-Za-z0-9_])", &["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"], false),
        Rule::new(r"(?<![A-Za-z0-9_])npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])", &["npm_"], false),
        Rule::new(r"(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{30,512}(?![A-Za-z0-9_-])", &["AIza"], false),
        Rule::new(r"(?<![A-Z0-9])AKIA[0-9A-Z]{16}(?![A-Z0-9])", &["AKIA"], false),
        Rule::new(r"(?<![A-Za-z0-9_-])glpat-[A-Za-z0-9_-]{20,256}(?![A-Za-z0-9_-])", &["glpat-"], false),
        Rule::new(r"(?<![A-Za-z0-9_])hf_[A-Za-z0-9]{30,256}(?![A-Za-z0-9_])", &["hf_"], false),
        Rule::new(r"(?<![A-Za-z0-9_-])GOCSPX-[A-Za-z0-9_-]{20,256}(?![A-Za-z0-9_-])", &["GOCSPX-"], false),
        Rule::new(r"(?<![A-Za-z0-9-])xapp-[A-Za-z0-9-]{10,512}(?![A-Za-z0-9-])", &["xapp-"], false),
        Rule::new(r"(?<![A-Za-z0-9_-])SG\.[A-Za-z0-9_-]{16,256}\.[A-Za-z0-9_-]{16,256}(?![A-Za-z0-9_-])", &["SG."], false),
        Rule::new(r"(?<![A-Za-z0-9_-])pypi-AgEI[A-Za-z0-9_-]{20,4096}(?![A-Za-z0-9_-])", &["pypi-AgEI"], false),
        Rule::new(r"(?i)(?<![A-Za-z0-9])(?:AccountKey|SharedAccessKey)=[A-Za-z0-9+/]{40,1024}={0,2}(?![A-Za-z0-9+/=])", &["accountkey", "sharedaccesskey"], true),
        Rule::new(r"https://hooks\.slack\.com/services/T[A-Z0-9]{1,64}/B[A-Z0-9]{1,64}/[A-Za-z0-9]{16,256}", &["https://hooks.slack.com/services/"], false),
        Rule::new(r"(?i)(?<![A-Za-z0-9_])[a-z][a-z0-9+.-]{0,30}://[^\s:/@]{1,256}:(?=[^\s/@]{0,256}[0-9])[^\s/@]{6,256}@", &["://"], false),
        Rule::new(r#"(?i)(?<![A-Za-z0-9])(?:authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|password|passwd|secret|client[-_]?secret|credential|account[-_]?key|shared[-_]?access[-_]?key)["']?\s*[:=]\s*(["'])(?=[^"'\s]{0,256}[0-9])(?=[^"'\s]{0,256}[A-Za-z])[^"'\s]{8,256}\1"#, &["authorization", "api_key", "apikey", "access_token", "accesstoken", "refresh_token", "refreshtoken", "id_token", "idtoken", "auth_token", "authtoken", "password", "passwd", "secret", "client_secret", "clientsecret", "credential", "account_key", "accountkey", "shared_access_key", "sharedaccesskey"], true),
        Rule::new(r#"(?im)(?:^\+?|[^\S\r\n])(?:export\s+)?[A-Za-z0-9_]{0,40}(?:password|passwd|secret|api_?key|access_?key|private_?key|auth_?token|access_?token|refresh_?token|credential)[A-Za-z0-9_]{0,40}\s*[:=]\s*(?=[^\s"'#]{0,256}[0-9])(?=[^\s"'#]{0,256}[A-Za-z])[^\s"'#(){}\[\].$,;]{8,256}[ \t]*(?:;[ \t]*)?(?:#.{0,256})?$"#, &["password", "passwd", "secret", "api_key", "apikey", "access_key", "accesskey", "private_key", "privatekey", "auth_token", "authtoken", "access_token", "accesstoken", "refresh_token", "refreshtoken", "credential"], true),
    ]
});

/// Greedy log and persistence redactions. The `$1` replacements keep the
/// credential name or scheme while masking the value.
pub static BROAD: LazyLock<Vec<(Rule, Replacement)>> = LazyLock::new(|| {
    vec![
        (Rule::new(r"(?i)(?<![A-Za-z0-9_])(Bearer|Basic)\s+[A-Za-z0-9._~+/\-]+=*", &["bearer", "basic"], true), Replacement::Group1Space("[redacted]")),
        (Rule::new(r"(?<![A-Za-z0-9_])(?:ya29\.[A-Za-z0-9._-]+|1//[A-Za-z0-9._-]+)$END", &["ya29.", "1//"], false), Replacement::Marker("[oauth token redacted]")),
        (Rule::new(r"(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{1,8192}\.[A-Za-z0-9_-]{1,8192}\.[A-Za-z0-9_-]{1,8192}", &["eyJ"], false), Replacement::Marker("[jwt redacted]")),
        (Rule::new(r"(?i)(?<![A-Za-z0-9_])(?:sk|rk|pk|xox[baprs])-[_A-Za-z0-9-]{12,}$END", &["sk-", "rk-", "pk-", "xoxb-", "xoxa-", "xoxp-", "xoxr-", "xoxs-"], false), Replacement::Marker("[credential redacted]")),
        (Rule::new(r"(?<![A-Za-z0-9_])(?:gh[pousr]_|github_pat_)[_A-Za-z0-9-]{12,}$END", &["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"], false), Replacement::Marker("[github credential redacted]")),
        (Rule::new(r"(?<![A-Za-z0-9_])AIza[0-9A-Za-z_-]{20,}$END", &["AIza"], false), Replacement::Marker("[google api key redacted]")),
        (Rule::new(r"(?<![A-Za-z0-9_])glpat-[A-Za-z0-9_-]{20,}", &["glpat-"], false), Replacement::Marker("[gitlab token redacted]")),
        (Rule::new(r"(?<![A-Za-z0-9_])hf_[A-Za-z0-9]{30,}", &["hf_"], false), Replacement::Marker("[hugging face token redacted]")),
        (Rule::new(r"(?<![A-Za-z0-9_])GOCSPX-[A-Za-z0-9_-]{20,}", &["GOCSPX-"], false), Replacement::Marker("[google oauth client secret redacted]")),
        (Rule::new(r"(?<![A-Za-z0-9_])xapp-[A-Za-z0-9-]{10,}", &["xapp-"], false), Replacement::Marker("[slack app token redacted]")),
        (Rule::new(r"(?<![A-Za-z0-9_])SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}", &["SG."], false), Replacement::Marker("[sendgrid key redacted]")),
        (Rule::new(r"(?<![A-Za-z0-9_])pypi-AgEI[A-Za-z0-9_-]{20,}", &["pypi-AgEI"], false), Replacement::Marker("[pypi token redacted]")),
        (Rule::new(r"(?i)(?<![A-Za-z0-9_])([a-z][a-z0-9+.-]{0,30}://[^\s:/@]{1,256}:)[^\s/@]{1,256}@", &["://"], false), Replacement::Group1At("[redacted]")),
        (Rule::new(r#"(?i)((?:"|')?(?:authorization|proxy-authorization|cookie|set-cookie|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|password|passwd|secret|client[-_]?secret|credential|accountkey|sharedaccesskey|contractorAuthorizationToken)(?:"|')?\s*[:=]\s*)((?:"[^"]*")|(?:'[^']*')|[^\s,;}]+)"#, &["authorization", "cookie", "api_key", "apikey", "access_token", "accesstoken", "refresh_token", "refreshtoken", "id_token", "idtoken", "password", "passwd", "secret", "client_secret", "clientsecret", "credential", "accountkey", "sharedaccesskey", "contractorauthorizationtoken"], true), Replacement::Group1("[redacted]")),
        (Rule::new(r"(?i)([?&](?:access_token|refresh_token|id_token|api_key|key|code|client_secret)=)[^&#\s]+", &["access_token=", "refresh_token=", "id_token=", "api_key=", "key=", "code=", "client_secret="], true), Replacement::Group1("[redacted]")),
    ]
});

fn replace(text: &str, rule: &Rule, replacement: &Replacement) -> Result<String, RedactionError> {
    let mut output = String::with_capacity(text.len());
    let mut cursor = 0;
    for captures in rule.regex.captures_iter(text) {
        let captures = captures.map_err(|_| RedactionError)?;
        let whole = captures.get(0).expect("whole match");
        output.push_str(&text[cursor..whole.start()]);
        match replacement {
            Replacement::Marker(marker) => output.push_str(marker),
            Replacement::Group1Space(suffix) => {
                output.push_str(captures.get(1).map(|m| m.as_str()).unwrap_or(""));
                output.push(' ');
                output.push_str(suffix);
            }
            Replacement::Group1(suffix) => {
                output.push_str(captures.get(1).map(|m| m.as_str()).unwrap_or(""));
                output.push_str(suffix);
            }
            Replacement::Group1At(suffix) => {
                output.push_str(captures.get(1).map(|m| m.as_str()).unwrap_or(""));
                output.push_str(suffix);
                output.push('@');
            }
        }
        cursor = whole.end();
    }
    output.push_str(&text[cursor..]);
    Ok(output)
}

pub fn redact_likely_text(text: &str) -> Result<String, RedactionError> {
    let lowercase = text.to_ascii_lowercase();
    let mut output = text.to_owned();
    for rule in LIKELY.iter() {
        if !rule.applies(&output, &lowercase) {
            continue;
        }
        output = replace(&output, rule, &Replacement::Marker("[credential redacted]"))?;
    }
    Ok(output)
}

pub fn redact_sensitive_text(text: &str) -> Result<String, RedactionError> {
    let lowercase = text.to_ascii_lowercase();
    let mut output = text.to_owned();
    for (rule, replacement) in BROAD.iter() {
        if !rule.applies(&output, &lowercase) {
            continue;
        }
        output = replace(&output, rule, replacement)?;
    }
    redact_likely_text(&output)
}
