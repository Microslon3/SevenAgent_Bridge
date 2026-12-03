use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Expiry {
    Timeout,
    Watchdog,
}

impl Expiry {
    pub(crate) fn reason(self) -> &'static str {
        match self {
            Self::Timeout => "timeout",
            Self::Watchdog => "watchdog_expired",
        }
    }

    pub(crate) fn exit_code(self) -> u32 {
        match self {
            Self::Timeout => 124,
            Self::Watchdog => 70,
        }
    }
}

pub(crate) struct Timers {
    run_until: Option<Instant>,
    watchdog_ms: u64,
    watchdog_until: Option<Instant>,
    lease_deadline_ms: u64,
}

impl Timers {
    pub(crate) fn new(
        timeout_ms: u64,
        watchdog_ms: u64,
        deadline_ms: u64,
        now: Instant,
        wall_ms: u64,
    ) -> Self {
        let mut timers = Self {
            run_until: (timeout_ms > 0).then(|| now + Duration::from_millis(timeout_ms)),
            watchdog_ms,
            watchdog_until: None,
            lease_deadline_ms: 0,
        };
        timers.set_watchdog(deadline_ms, now, wall_ms);
        timers
    }

    fn set_watchdog(&mut self, deadline_ms: u64, now: Instant, wall_ms: u64) {
        if self.watchdog_ms == 0 {
            return;
        }
        let remaining_ms = if deadline_ms == 0 {
            self.watchdog_ms
        } else {
            self.watchdog_ms.min(deadline_ms.saturating_sub(wall_ms))
        };
        self.lease_deadline_ms = deadline_ms;
        self.watchdog_until = Some(now + Duration::from_millis(remaining_ms));
    }

    pub(crate) fn remaining(&self, now: Instant, wall_ms: u64) -> Option<(Expiry, Duration)> {
        let timeout = self.run_until.map(|until| (Expiry::Timeout, until));
        let watchdog = self.watchdog_until.map(|until| {
            let lease_until = match self.lease_deadline_ms {
                0 => None,
                deadline if deadline >= wall_ms => {
                    now.checked_add(Duration::from_millis(deadline - wall_ms))
                }
                deadline => Some(
                    now.checked_sub(Duration::from_millis(wall_ms - deadline))
                        .unwrap_or(now),
                ),
            };
            (
                Expiry::Watchdog,
                lease_until.map_or(until, |lease| until.min(lease)),
            )
        });
        // Choose the earlier deadline before clamping. After a stall both timers
        // can be overdue, but the first deadline still determines the cause.
        watchdog
            .into_iter()
            .chain(timeout)
            .min_by_key(|(_, until)| *until)
            .map(|(expiry, until)| (expiry, until.saturating_duration_since(now)))
    }

    pub(crate) fn heartbeat(
        &mut self,
        deadline_ms: u64,
        now: Instant,
        wall_ms: u64,
    ) -> Result<(), Expiry> {
        if let Some((expiry, Duration::ZERO)) = self.remaining(now, wall_ms) {
            return Err(expiry);
        }
        if self.watchdog_ms != 0 && deadline_ms <= wall_ms {
            return Err(Expiry::Watchdog);
        }
        self.set_watchdog(deadline_ms, now, wall_ms);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn heartbeat_extends_watchdog_and_leaves_run_limit_in_place() {
        let start = Instant::now();
        let mut timers = Timers::new(1_500, 1_000, 6_000, start, 5_000);
        let now = start + Duration::from_millis(750);
        assert_eq!(timers.heartbeat(6_750, now, 5_750), Ok(()));
        assert_eq!(
            timers.remaining(now, 5_750),
            Some((Expiry::Timeout, Duration::from_millis(750)))
        );
    }

    #[test]
    fn an_expired_watchdog_cannot_be_revived_even_if_wall_clock_moves_back() {
        let start = Instant::now();
        let mut timers = Timers::new(0, 1_000, 5_400, start, 5_000);
        assert_eq!(
            timers.heartbeat(7_000, start + Duration::from_millis(400), 4_900),
            Err(Expiry::Watchdog)
        );
        assert_eq!(
            timers.remaining(start, 5_400),
            Some((Expiry::Watchdog, Duration::ZERO))
        );
    }

    #[test]
    fn a_stalled_guard_reports_the_first_deadline_even_when_both_are_overdue() {
        let start = Instant::now();
        let now = start + Duration::from_secs(2);
        let watchdog_first = Timers::new(1_500, 1_000, 6_000, start, 5_000);
        let timeout_first = Timers::new(500, 1_000, 6_000, start, 5_000);
        assert_eq!(
            watchdog_first.remaining(now, 7_000),
            Some((Expiry::Watchdog, Duration::ZERO))
        );
        assert_eq!(
            timeout_first.remaining(now, 7_000),
            Some((Expiry::Timeout, Duration::ZERO))
        );
    }
}
