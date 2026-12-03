use bridge_windows_job_accounting::active_process_count;
use std::io;
use std::os::windows::io::AsHandle;
use std::thread;
use std::time::{Duration, Instant};
use win_custody::Job;

pub(crate) fn wait_until_empty(job: &Job, budget: Duration) -> io::Result<bool> {
    let started = Instant::now();
    loop {
        if active_process_count(job.as_handle())? == 0 {
            return Ok(true);
        }
        let remaining = budget.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            return Ok(false);
        }
        thread::sleep(remaining.min(Duration::from_millis(20)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use win_custody::{JobLimits, Launch};

    #[test]
    fn a_job_with_a_suspended_member_is_only_empty_after_termination() -> io::Result<()> {
        let job = Job::create(&JobLimits::new().kill_on_close(true))?;
        let fixture = Launch::new(std::env::current_exe()?).spawn_suspended_in_job(&job)?;
        assert!(!wait_until_empty(&job, Duration::ZERO)?);
        job.terminate(70)?;
        drop(fixture);
        assert!(wait_until_empty(&job, Duration::from_secs(3))?);
        Ok(())
    }
}
