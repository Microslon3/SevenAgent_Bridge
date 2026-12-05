use super::*;

fn likely(text: &str) -> String { redact_likely(text).unwrap() }
fn sensitive(text: &str) -> String { redact_sensitive(text).unwrap() }
fn patch_hits(text: &str) -> Vec<usize> { patch_likely_secret_lines(text).unwrap() }

const KEY_BODY: &str = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7G05KEYBODYx";

#[test]
fn private_key_blocks_are_cut_with_and_without_an_end_marker() {
    let terminated = format!("before\n-----BEGIN PRIVATE KEY-----\n{KEY_BODY}\n-----END PRIVATE KEY-----\nafter");
    let redacted = likely(&terminated);
    assert!(!redacted.contains(KEY_BODY));
    assert!(redacted.contains("before") && redacted.contains("after"));

    let truncated = format!("before\n-----BEGIN RSA PRIVATE KEY-----\n{KEY_BODY}\n{KEY_BODY}");
    let redacted = likely(&truncated);
    assert!(!redacted.contains(KEY_BODY));
    assert!(redacted.contains("before"));
}

#[test]
fn likely_tokens_are_redacted_and_ordinary_code_is_not() {
    let secrets = [
        "Bearer G05bearerTokenValue1234567890abc",
        "Basic dXNlcjpHMDVwYXNzd29yZDE=",
        "ya29.G05googleOauthAccessTokenValue123",
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJHMDUtdXNlciJ9.G05jwtSignatureValue12",
        "sk-proj-G05openaiKeyValue1234567890",
        "sk_live_G05stripeKeyValue123456",
        "xoxb-1234567890-G05slackBotToken",
        "ghp_G05githubTokenValue1234567890ab",
        "npm_G05npmTokenValue00000000000000000000",
        "AIzaG05googleApiKeyValue12345678901234",
        "AKIAG05AWSKEY7654321",
        "glpat-G05gitlabTokenValue12345",
        "hf_G05huggingFaceTokenValue1234567890ab",
        "GOCSPX-G05googleClientSecret12345",
        "xapp-1-A0G05-1234567890-G05slackAppToken",
        "SG.G05sendgridKeyIdAB.G05sendgridSecretValue12345",
        "pypi-AgEIcHlwaS5vcmcG05pypiTokenValue123456",
        "AccountKey=G05azureAccountKeyValue0123456789abcdefABCDEFGHIJKLMNOPqrstuv==",
        "https://hooks.slack.com/services/TG05TEAM/BG05BOT/G05slackWebhookSecret1",
        "postgres://g05user:G05dbPass99@db.example.invalid/app",
        r#"config = { apiKey: "G05quotedApiKey42" }"#,
        "DB_PASSWORD=G05envPasswordValue7",
    ];
    for secret in secrets {
        let redacted = likely(secret);
        assert_ne!(redacted, secret, "not redacted: {secret}");
        assert!(redacted.contains("redacted"), "no marker for: {secret}");
    }
    let ordinary = "password = getpass.getpass()\n// Basic usage\ntoken_type = TokenType.INT64\nsk-spinner-plane";
    assert_eq!(likely(ordinary), ordinary);
}

#[test]
fn sensitive_redaction_keeps_names_and_masks_values() {
    let text = "Authorization: Bearer abc123\nDB_PASSWORD=hunter2\nurl?access_token=abc";
    let redacted = sensitive(text);
    assert!(redacted.contains("Authorization:"));
    assert!(!redacted.contains("hunter2"));
    assert!(!redacted.contains("abc123"));
    assert!(redacted.contains("[redacted]"));
}

#[test]
fn patch_lines_flag_added_secrets_only() {
    let patch = [
        "diff --git a/a b/a",
        "--- a/a",
        "+++ b/a",
        "@@ -1 +1,3 @@",
        "+DB_PASSWORD=G05envPasswordValue7",
        "-DB_PASSWORD=G05oldPasswordValue7",
        " context password = getpass.getpass()",
        "+password = getpass.getpass()",
    ]
    .join("\n");
    assert_eq!(patch_hits(&patch), vec![5]);

    let key = format!("+-----BEGIN PRIVATE KEY-----\n+{KEY_BODY}\n+{KEY_BODY}");
    assert_eq!(patch_hits(&key), vec![1]);
    let comment = "+// -----BEGIN PRIVATE KEY-----";
    assert!(patch_hits(comment).is_empty());
}
