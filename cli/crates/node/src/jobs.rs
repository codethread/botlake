//! Owned jobs for `lake eval` and the install step of `lake start --install`:
//! one child in its own process group, killed as a group on deadline or cancel.
//! Built on the custody platform layer so the kill has the same anchor as custody.
//!
//! Everything JavaScript hands in is snapshotted on the JS thread before the
//! promise exists. The job itself is a plain future on the shared pool: it
//! waits on the shared timer, the cancel signal and the observer's exit notice,
//! so a quiet child holds no thread. Once started, the future owns the child
//! until it is reaped, whether or not JavaScript still wants the reply.
use crate::{bridge, bytes::OwnedBytes, diagnostics};
use botlake_custody::job::Job;
use botlake_custody::platform::{Platform, SpawnSpec};
use futures_channel::oneshot;
use futures_timer::Delay;
use futures_util::FutureExt;
use futures_util::future;
use napi::bindgen_prelude::{Env, PromiseRaw};
use napi::{Error, Result};
use napi_derive::napi;
use std::collections::HashMap;
use std::ffi::OsString;
use std::io;
use std::os::fd::{AsFd, BorrowedFd, FromRawFd, OwnedFd, RawFd};
use std::panic::AssertUnwindSafe;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

#[cfg(all(feature = "panic-probe", not(test)))]
#[path = "jobs_probe.rs"]
mod probe;

/// How often a failed job's leader is checked for exit.
const RECLAIM_POLL: Duration = Duration::from_millis(50);

#[napi(object)]
pub struct JobFd {
    /// Descriptor in this process, duplicated on entry. JS keeps ownership.
    pub source: f64,
    /// Descriptor number the child sees. Stdout and stderr are required.
    pub target: f64,
}

#[napi(object, object_to_js = false)]
pub struct JobSpec {
    pub argv: Vec<String>,
    pub env: HashMap<String, String>,
    /// Absolute.
    pub cwd: String,
    pub stdin: OwnedBytes,
    /// A non-negative safe integer.
    pub timeout_ms: f64,
    pub fds: Vec<JobFd>,
}

#[napi(object)]
pub struct JobExit {
    pub code: i32,
    pub signal: Option<String>,
    /// The group was killed for a deadline or cancel, whatever the leader's own status.
    pub killed: bool,
}

/// Single use: the first `runOwnedJob` consumes the receiving end. `cancel()`
/// may be called any number of times, before or after the job. Abandoning the
/// handle without cancelling never kills the job.
#[napi]
pub struct JobCancel {
    trigger: Mutex<Option<oneshot::Sender<()>>>,
    signal: Mutex<Option<oneshot::Receiver<()>>>,
    started: Arc<AtomicBool>,
}

#[napi]
impl JobCancel {
    /// On a rejected completion this distinguishes failure to spawn from an unconfirmed exit.
    #[napi(getter, catch_unwind)]
    pub fn started(&self) -> bool {
        self.started.load(Ordering::Acquire)
    }

    #[napi(catch_unwind)]
    pub fn cancel(&self) {
        let trigger = lock(&self.trigger).take();
        if let Some(trigger) = trigger {
            // A finished job has dropped its receiver.
            let _ = trigger.send(());
        }
    }
}

#[napi(catch_unwind)]
pub fn new_job_cancel() -> JobCancel {
    let (trigger, signal) = oneshot::channel();
    JobCancel {
        trigger: Mutex::new(Some(trigger)),
        signal: Mutex::new(Some(signal)),
        started: Arc::new(AtomicBool::new(false)),
    }
}

/// Snapshots input and descriptors before scheduling the spawn.
#[napi(catch_unwind)]
pub fn run_owned_job<'env>(
    env: &'env Env,
    spec: JobSpec,
    handle: &JobCancel,
) -> Result<PromiseRaw<'env, JobExit>> {
    let entry = Entry::snapshot(spec, Instant::now());
    let cancel = lock(&handle.signal).take();
    let started = Arc::clone(&handle.started);
    bridge::promise(env, async move {
        let cancel = cancel.ok_or_else(|| Error::from_reason("job cancel handle already used"))?;
        run(entry.map_err(to_napi)?, cancel, &started).await
    })
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// Everything the job needs, detached from JavaScript.
struct Entry {
    spec: SpawnSpec,
    fds: Vec<(OwnedFd, RawFd)>,
    deadline: Instant,
}

impl Entry {
    fn snapshot(spec: JobSpec, started: Instant) -> io::Result<Self> {
        let ms = spec.timeout_ms;
        if !(ms.is_finite() && ms >= 0.0 && ms.fract() == 0.0 && ms <= 9007199254740991.0) {
            return Err(invalid("timeoutMs must be a non-negative safe integer"));
        }
        let deadline = started
            .checked_add(Duration::from_millis(ms as u64))
            .ok_or_else(|| invalid("timeoutMs is too large to schedule"))?;
        // Check every source before duplicating any: a copy lands on the lowest
        // free number, which could otherwise make a closed source look open.
        let mut mappings = Vec::with_capacity(spec.fds.len());
        for fd in spec.fds {
            let (source, target) = (fd_number(fd.source)?, fd_number(fd.target)?);
            // SAFETY: F_GETFD only inspects the number.
            if unsafe { libc::fcntl(source, libc::F_GETFD) } == -1 {
                return Err(invalid(&format!("job fd source {source} is not open")));
            }
            mappings.push((source, target));
        }
        let fds = mappings
            .into_iter()
            .map(|(source, target)| Ok((duplicate(source)?, target)))
            .collect::<io::Result<_>>()?;
        Ok(Self {
            spec: SpawnSpec {
                argv: spec.argv.into_iter().map(OsString::from).collect(),
                env: spec
                    .env
                    .into_iter()
                    .map(|(k, v)| (OsString::from(k), OsString::from(v)))
                    .collect(),
                cwd: PathBuf::from(spec.cwd),
                stdin: spec.stdin.0,
            },
            fds,
            deadline,
        })
    }
}

// napi_get_value_int32 would truncate and could silently select an unrelated fd.
fn fd_number(n: f64) -> io::Result<RawFd> {
    if n.fract() == 0.0 && (0.0..=f64::from(i32::MAX)).contains(&n) {
        Ok(n as i32)
    } else {
        Err(invalid("job descriptor must be a non-negative int32"))
    }
}

/// A close-on-exec copy that outlives JS closing its descriptor.
fn duplicate(fd: RawFd) -> io::Result<OwnedFd> {
    // SAFETY: F_DUPFD_CLOEXEC only reads the number; failure is reported as an error.
    let copy = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 0) };
    if copy == -1 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the new descriptor is ours alone.
    Ok(unsafe { OwnedFd::from_raw_fd(copy) })
}

async fn run(
    entry: Entry,
    mut cancel: oneshot::Receiver<()>,
    started: &AtomicBool,
) -> Result<JobExit> {
    let platform = bridge::platform()?;
    let Entry {
        spec,
        fds,
        deadline,
    } = entry;
    let mappings: Vec<(BorrowedFd<'_>, RawFd)> = fds
        .iter()
        .map(|(fd, target)| (fd.as_fd(), *target))
        .collect();
    if Instant::now() >= deadline {
        return Err(Error::from_reason(
            "owned job deadline exceeded before start",
        ));
    }
    if let Ok(Some(())) = cancel.try_recv() {
        return Err(Error::from_reason("owned job cancelled before start"));
    }
    let mut job = Job::start(platform, &spec, &mappings).map_err(to_napi)?;
    started.store(true, Ordering::Release);
    // The child has its own copies. Nothing the caller supplied, stdin included,
    // or any pipe end of ours, should outlive the spawn.
    drop(mappings);
    drop(fds);
    drop(spec);
    let waited = AssertUnwindSafe(job.wait(platform, deadline, async move {
        if cancel.await.is_err() {
            future::pending::<()>().await;
        }
    }))
    .catch_unwind()
    .await;
    let error = match waited {
        Ok(Ok(())) => {
            let exit = job.finish(platform).map_err(to_napi)?;
            return Ok(JobExit {
                code: exit.exit.code,
                signal: exit.exit.signal,
                killed: exit.killed,
            });
        }
        Ok(Err(error)) => to_napi(error),
        Err(panic) => Error::from_reason(format!(
            "owned job wait panicked: {}",
            panic
                .downcast_ref::<String>()
                .map(String::as_str)
                .or_else(|| panic.downcast_ref::<&str>().copied())
                .unwrap_or("non-string panic")
        )),
    };
    // No exit notice can be relied on. Reject now; the pool still owns the anchor.
    schedule_reclaim(platform, job);
    Err(error)
}

fn schedule_reclaim<A: Send + 'static>(
    platform: &'static (impl Platform<Anchor = A> + Sync),
    job: Job<A>,
) {
    let pid = job.leader_pid(platform);
    match bridge::executor() {
        Ok(pool) => pool.spawn_ok(async move {
            if AssertUnwindSafe(reclaim(platform, job, pid))
                .catch_unwind()
                .await
                .is_err()
            {
                diagnostics::RECLAIM_PANIC.record(pid, None);
            }
        }),
        Err(_) => diagnostics::RECLAIM_UNSCHEDULED.record(pid, None),
    }
}

/// After a failed wait: signal the group once (a no-op if a kill already went
/// out), wait for the exit notice to be delivered or abandoned so the reap
/// cannot block on it, poll the leader on the shared timer (the notice may
/// have been an observer fault) and reap. Inspect reports detached failures.
/// A lost anchor (`ECHILD`) ends the poll without risking another process.
async fn reclaim<A>(platform: &impl Platform<Anchor = A>, mut job: Job<A>, pid: libc::pid_t) {
    if let Err(e) = job.kill(platform) {
        diagnostics::RECLAIM_KILL.record(pid, Some(&e));
    }
    job.observed().await;
    loop {
        match job.exited(platform) {
            Ok(true) => break,
            Ok(false) => Delay::new(RECLAIM_POLL).await,
            Err(e) => {
                diagnostics::RECLAIM_CHECK.record(pid, Some(&e));
                return;
            }
        }
    }
    if let Err(e) = job.finish(platform) {
        diagnostics::RECLAIM_REAP.record(pid, Some(&e));
    }
}

fn to_napi(error: io::Error) -> Error {
    Error::from_reason(error.to_string())
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}
