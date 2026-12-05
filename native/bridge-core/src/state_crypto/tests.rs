use super::*;

fn key() -> String {
    STANDARD.encode([7u8; KEY_BYTES])
}

#[test]
fn encrypt_decrypt_round_trip_binds_the_aad() {
    let encrypted = encrypt(&key(), &STANDARD.encode(b"payload"), "job-1").unwrap();
    let parsed: Value = serde_json::from_str(&encrypted).unwrap();
    assert_eq!(parsed["v"], 1);
    assert_eq!(parsed["alg"], CIPHER);
    let plaintext = decrypt(&key(), &encrypted, "job-1", usize::MAX).unwrap();
    assert_eq!(STANDARD.decode(plaintext).unwrap(), b"payload");
    assert!(decrypt(&key(), &encrypted, "job-2", usize::MAX).is_err());
}

#[test]
fn decrypt_rejects_tampering_bounds_and_wrong_keys() {
    let encrypted = encrypt(&key(), &STANDARD.encode(b"payload"), "job").unwrap();
    let mut parsed: Value = serde_json::from_str(&encrypted).unwrap();
    parsed["ciphertext"] = STANDARD.encode(b"tampered").into();
    assert!(decrypt(&key(), &parsed.to_string(), "job", usize::MAX).is_err());
    let wrong = STANDARD.encode([9u8; KEY_BYTES]);
    assert!(decrypt(&wrong, &encrypted, "job", usize::MAX).is_err());
    assert!(decrypt(&key(), &encrypted, "job", 1).is_err());
    assert!(decrypt(&key(), "{}", "job", usize::MAX).is_err());
    assert!(decrypt("not-base64", &encrypted, "job", usize::MAX).is_err());
    assert!(encrypt("short", &STANDARD.encode(b"x"), "").is_err());
}
