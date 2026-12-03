//! Windows creation times at the precision stored by Bridge snapshots.

pub(crate) const UNIX_EPOCH_FILETIME: u64 = 116_444_736_000_000_000;
const TICKS_PER_MICROSECOND: u64 = 10;

pub(crate) fn snapshot_filetime(filetime: u64) -> Option<u64> {
    (UNIX_EPOCH_FILETIME..=i64::MAX as u64)
        .contains(&filetime)
        .then_some(filetime - filetime % TICKS_PER_MICROSECOND)
}

pub(crate) fn parse_snapshot_filetime(value: &str) -> Option<u64> {
    if value.starts_with('0') || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let filetime = value.parse().ok()?;
    (snapshot_filetime(filetime)? == filetime).then_some(filetime)
}
