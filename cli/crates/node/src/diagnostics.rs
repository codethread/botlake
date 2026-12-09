//! Process-lifetime fault counters with one bounded sample per fault kind.
//! Producers do no I/O or N-API work. Only inspect renders the samples.
use crate::bridge;
use napi_derive::napi;
use std::io;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};

const FILE_TAIL_BYTES: usize = 128;
static PANICS: AtomicU32 = AtomicU32::new(0);
static LAST_PANIC: Mutex<Option<PanicSite>> = Mutex::new(None);

#[derive(Clone, Copy)]
struct PanicSite {
    file_tail: [u8; FILE_TAIL_BYTES],
    len: usize,
    line: u32,
    column: u32,
}

// The default Rust hook writes before catch_unwind can contain the panic. The
// addon owns its hook; don't install one when using custody as a Rust library.
#[napi_derive::module_init]
fn install_panic_hook() {
    std::panic::set_hook(Box::new(|info| {
        if let (Some(location), Ok(mut site)) = (info.location(), LAST_PANIC.try_lock()) {
            let file = location.file().as_bytes();
            let mut file_tail = [0; FILE_TAIL_BYTES];
            for (out, byte) in file_tail.iter_mut().rev().zip(file.iter().rev()) {
                *out = *byte;
            }
            *site = Some(PanicSite {
                file_tail,
                len: file.len().min(FILE_TAIL_BYTES),
                line: location.line(),
                column: location.column(),
            });
        }
        // Even if reading/updating the sample won the lock, count this panic.
        PANICS.fetch_add(1, Ordering::Release);
    }));
}

pub(crate) static RECLAIM_PANIC: JobFaultCounter = JobFaultCounter::new();
pub(crate) static RECLAIM_UNSCHEDULED: JobFaultCounter = JobFaultCounter::new();
pub(crate) static RECLAIM_KILL: JobFaultCounter = JobFaultCounter::new();
pub(crate) static RECLAIM_CHECK: JobFaultCounter = JobFaultCounter::new();
pub(crate) static RECLAIM_REAP: JobFaultCounter = JobFaultCounter::new();

pub(crate) struct JobFaultCounter {
    count: AtomicU32,
    // Keep PID and errno from the same fault even if different jobs race.
    last: AtomicU64,
}

impl JobFaultCounter {
    const fn new() -> Self {
        Self {
            count: AtomicU32::new(0),
            last: AtomicU64::new(0),
        }
    }

    pub(crate) fn record(&self, pid: libc::pid_t, error: Option<&io::Error>) {
        let errno = error.and_then(io::Error::raw_os_error).unwrap_or(0);
        self.last.store(
            (u64::from(pid as u32) << 32) | u64::from(errno as u32),
            Ordering::Relaxed,
        );
        self.count.fetch_add(1, Ordering::Release);
    }

    fn inspect(&self) -> JobFaults {
        let count = self.count.load(Ordering::Acquire);
        let sample = self.last.load(Ordering::Relaxed);
        let pid = (sample >> 32) as i32;
        let errno = sample as i32;
        JobFaults {
            count,
            last_pid: (pid != 0).then_some(pid),
            last_error: (errno != 0).then(|| io::Error::from_raw_os_error(errno).to_string()),
        }
    }
}

#[napi(object, use_nullable = true)]
pub struct JobFaults {
    pub count: u32,
    /// The process group is named by the same PID.
    pub last_pid: Option<i32>,
    pub last_error: Option<String>,
}

#[napi(object, use_nullable = true)]
pub struct NativeDiagnostics {
    pub panics: u32,
    pub last_panic_location: Option<String>,
    pub exit_notice_panics: u32,
    pub last_exit_notice_panic_pid: Option<i32>,
    pub job_reclaim_panics: JobFaults,
    pub job_reclaim_unscheduled: JobFaults,
    pub job_kill_failures: JobFaults,
    pub job_exit_check_failures: JobFaults,
    pub job_reap_failures: JobFaults,
}

#[napi(catch_unwind)]
pub fn native_diagnostics() -> NativeDiagnostics {
    let panics = PANICS.load(Ordering::Acquire);
    let site = LAST_PANIC.try_lock().ok().and_then(|site| *site);
    let last_panic_location = site.map(|site| {
        let file = String::from_utf8_lossy(&site.file_tail[FILE_TAIL_BYTES - site.len..]);
        format!("{file}:{}:{}", site.line, site.column)
    });
    let (exit_notice_panics, last_exit_notice_panic_pid) = bridge::exit_notice_panics();
    NativeDiagnostics {
        panics,
        last_panic_location,
        exit_notice_panics,
        last_exit_notice_panic_pid,
        job_reclaim_panics: RECLAIM_PANIC.inspect(),
        job_reclaim_unscheduled: RECLAIM_UNSCHEDULED.inspect(),
        job_kill_failures: RECLAIM_KILL.inspect(),
        job_exit_check_failures: RECLAIM_CHECK.inspect(),
        job_reap_failures: RECLAIM_REAP.inspect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_snapshot_contains_bounded_samples_not_panic_payloads() {
        let before = native_diagnostics();
        let _ = std::panic::catch_unwind(|| panic!("private panic payload"));
        RECLAIM_KILL.record(123, Some(&io::Error::from_raw_os_error(libc::EPERM)));
        RECLAIM_KILL.record(456, Some(&io::Error::from_raw_os_error(libc::ECHILD)));

        let snapshot = native_diagnostics();
        assert_eq!(snapshot.panics, before.panics + 1);
        let location = snapshot.last_panic_location.unwrap();
        assert!(location.contains("diagnostics.rs:"));
        assert!(!location.contains("private panic payload"));
        assert_eq!(snapshot.job_kill_failures.count, 2);
        assert_eq!(snapshot.job_kill_failures.last_pid, Some(456));
        assert_eq!(
            snapshot.job_kill_failures.last_error,
            Some(io::Error::from_raw_os_error(libc::ECHILD).to_string())
        );
    }
}
