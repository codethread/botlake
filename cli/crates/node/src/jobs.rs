//! Owned jobs for `lake eval` and the install step of `lake start --install`:
//! one child in its own process group, killed as a group on deadline or cancel.
//! Built on the custody platform layer so the kill has the same anchor as custody.
//!
//! Everything JavaScript hands in is snapshotted on the JS thread before the
//! promise exists. The job itself is a plain future on the shared pool: it
//! waits on the shared timer, the cancel signal and the observer's exit notice,
//! so a quiet child holds no thread. Once started, the future owns the child
//! until it is reaped, whether or not JavaScript still wants the reply.
use crate::bridge;
use botlake_custody::job::Job;
use botlake_custody::platform::{Anchor, Native, SpawnSpec};
use futures_channel::oneshot;
use futures_timer::Delay;
use futures_util::future::{self, Either};
use napi::bindgen_prelude::{Env, PromiseRaw, Uint8Array};
use napi::{Error, Result};
use napi_derive::napi;
use std::collections::HashMap;
use std::ffi::OsString;
use std::io;
use std::os::fd::{AsFd, BorrowedFd, FromRawFd, OwnedFd, RawFd};
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// How long a failed job may hold its reply while the child is being reclaimed.
const RECLAIM_GRACE: Duration = Duration::from_secs(1);

#[napi(object)]
pub struct JobFd {
    /// Descriptor in this process, duplicated on entry. JS keeps ownership.
    pub source: i32,
    /// Descriptor number the child sees. Stdout and stderr are required.
    pub target: i32,
}

#[napi(object)]
pub struct JobSpec {
    pub argv: Vec<String>,
    pub env: HashMap<String, String>,
    /// Absolute.
    pub cwd: String,
    pub stdin: Uint8Array,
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
}

#[napi]
impl JobCancel {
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
    }
}

/// Rejections are all asynchronous, including bad input and spawn failure.
#[napi(catch_unwind)]
pub fn run_owned_job<'env>(
    env: &'env Env,
    spec: JobSpec,
    handle: &JobCancel,
) -> Result<PromiseRaw<'env, JobExit>> {
    let entry = Entry::snapshot(spec, Instant::now());
    let cancel = lock(&handle.signal).take();
    bridge::promise(env, async move {
        let cancel = cancel.ok_or_else(|| Error::from_reason("job cancel handle already used"))?;
        run(entry.map_err(to_napi)?, cancel).await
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
        for fd in &spec.fds {
            // SAFETY: F_GETFD only inspects the number.
            if fd.source < 0 || unsafe { libc::fcntl(fd.source, libc::F_GETFD) } == -1 {
                return Err(invalid(&format!("job fd source {} is not open", fd.source)));
            }
        }
        let fds = spec
            .fds
            .iter()
            .map(|fd| Ok((duplicate(fd.source)?, fd.target)))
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
                stdin: spec.stdin.to_vec(),
            },
            fds,
            deadline,
        })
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

/// If the future is dropped while the child runs (a panic, or the pool going
/// away), signal the group. Reaping would block, so it is left to process exit.
struct Owned {
    platform: &'static Native,
    job: Option<Job<Anchor>>,
}

impl Drop for Owned {
    fn drop(&mut self) {
        if let Some(job) = &mut self.job {
            let _ = job.kill(self.platform);
        }
    }
}

async fn run(entry: Entry, mut cancel: oneshot::Receiver<()>) -> Result<JobExit> {
    // A handle dropped without cancelling is an error here, not a cancel.
    if let Ok(Some(())) = cancel.try_recv() {
        return Err(Error::from_reason("owned job cancelled before start"));
    }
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
    let job = Job::start(platform, &spec, &mappings).map_err(to_napi)?;
    // The child has its own copies; ours must not hold a pipe open.
    drop(mappings);
    drop(fds);
    let mut owned = Owned {
        platform,
        job: Some(job),
    };
    let waited = owned
        .job
        .as_mut()
        .expect("job was just stored")
        .wait(platform, deadline, async move {
            if cancel.await.is_err() {
                future::pending::<()>().await;
            }
        })
        .await;
    let job = owned.job.take().expect("job is still owned");
    if let Err(error) = waited {
        reclaim_within_grace(platform, job).await;
        return Err(to_napi(error));
    }
    let exit = job.finish(platform).map_err(to_napi)?;
    Ok(JobExit {
        code: exit.exit.code,
        signal: exit.exit.signal,
        killed: exit.killed,
    })
}

/// The wait failed, so no exit notice can be relied on. Give the reply a short
/// grace for the child to be gone; past that, the pool keeps reclaiming it.
async fn reclaim_within_grace(platform: &'static Native, job: Job<Anchor>) {
    let reclaim = Box::pin(reclaim(platform, job));
    if let Either::Right((_, rest)) = future::select(reclaim, Delay::new(RECLAIM_GRACE)).await
        && let Ok(pool) = bridge::executor()
    {
        pool.spawn_ok(rest);
    }
}

/// Kill, then poll for the leader's exit without a thread. Reaping happens only
/// once the leader is gone, so it cannot block. A lost anchor is never reaped
/// by number.
async fn reclaim(platform: &'static Native, mut job: Job<Anchor>) {
    let mut pause = Duration::from_millis(5);
    loop {
        if let Err(error) = job.kill(platform)
            && error.raw_os_error() == Some(libc::ECHILD)
        {
            return;
        }
        match job.exited(platform) {
            Ok(true) => {
                let _ = job.finish(platform);
                return;
            }
            Ok(false) => {}
            Err(_) => return,
        }
        Delay::new(pause).await;
        pause = (pause * 2).min(Duration::from_millis(250));
    }
}

fn to_napi(error: io::Error) -> Error {
    Error::from_reason(error.to_string())
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}
