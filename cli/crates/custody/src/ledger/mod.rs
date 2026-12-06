//! The custody ledger: reservations, records, tombstones and the cancel/reap
//! fence of Go's `process.Custody`, on top of the platform trait.
//!
//! # Execution contract
//!
//! [`Custody::call`] takes a `process.*` operation name and its payload bytes
//! and returns a [`Reply`]:
//!
//! - `process.launch`, `process.get`, `process.list-owned` and
//!   `process.acknowledge` are always [`Reply::Ready`]. Under the ledger lock
//!   they do only bounded work: map updates, creating or removing one output
//!   directory, and one `posix_spawn`.
//! - `process.cancel` is `Ready` when the answer is already known (a rejected
//!   request or a terminal record) and otherwise [`Reply::Later`]. The TERM,
//!   grace, KILL, grace escalation runs as a task on the caller-supplied
//!   executor and keeps running if the `Pending` is dropped.
//! - [`Custody::shutdown`] always completes later.
//!
//! No call waits while holding the ledger lock, and no task is submitted while
//! it is held. Waiting never holds a thread: exit notices from the platform
//! observer are queued to one task that claims and reaps, and reaping an
//! observed exit does not block. Timers come from the [`Clock`]. If the
//! observer fails for a child, the child stays cancellable and its exit is
//! polled without blocking until it can be reaped. Group scans and signals are
//! synchronous system calls on the executor, so it must not be the JavaScript
//! thread, and its wakers must only schedule, never poll inline: custody
//! fires completion events while holding the ledger lock.
//!
//! A panic inside custody is contained at [`Custody::call`],
//! [`Custody::shutdown`] and in every task. It faults the instance: launches
//! are refused and [`Custody::fault`] reports it. Existing children are left
//! running and stay observable and cancellable; an interrupted cleanup hands
//! its unreaped leader back to the ledger.
mod clock;
mod record;
mod spec;

pub use clock::{Clock, SystemClock};
pub use record::{
    ActiveProcess, CancellationResult, ExitResult, LaunchFailure, LiveHandle, OutputRefs, Phase,
    Record, Stop,
};
pub use spec::LaunchSpec;

use crate::go;
use crate::platform::{Exit, ExitNotice, Platform, SpawnSpec};
use futures_channel::{mpsc, oneshot};
use futures_util::future::{Fuse, FusedFuture, FutureExt, Shared as SharedFuture};
use futures_util::task::{Spawn, SpawnExt};
use futures_util::{StreamExt, select_biased};
use std::any::Any;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::ffi::OsString;
use std::fmt;
use std::fs::{self, DirBuilder, OpenOptions};
use std::future::Future;
use std::io;
use std::mem;
use std::os::fd::AsFd;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::task::{Context, Poll};
use std::time::Duration;

/// The supervisor's environment, passed on every launch because JavaScript's
/// view may differ from the C environment.
pub type Env = BTreeMap<OsString, OsString>;

const GRACE: Duration = Duration::from_secs(2);
const POLL: Duration = Duration::from_millis(10);
const SETTLE: Duration = Duration::from_secs(5);
/// How often a child whose exit observation failed is checked for exit.
const UNOBSERVED_POLL: Duration = Duration::from_millis(100);
const OWNER_REASON: &str = "cancelled by owner";
const SHUTDOWN_REASON: &str = "Botlake shutdown";
const ABANDONED: &str = "process-tree cleanup was abandoned";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorKind {
    /// The payload or launch specification was rejected.
    Request,
    UnknownHandle,
    DifferentOwner,
    NotTerminal,
    /// The owner and key were reserved with a different specification.
    Conflict,
    /// The owner and key were acknowledged; the tombstone refuses relaunch.
    Acknowledged,
    Closed,
    Faulted,
    Io,
    /// Process-tree cleanup failed or did not settle.
    Cleanup,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error {
    pub kind: ErrorKind,
    pub message: String,
}

impl Error {
    fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Error {}

/// Result bytes are Go's `json.Marshal` output for the operation's result.
pub enum Reply {
    Ready(Result<Vec<u8>, Error>),
    Later(Pending<Vec<u8>>),
}

/// Completed by a custody task. Dropping it abandons only the reply.
pub struct Pending<T>(oneshot::Receiver<Result<T, Error>>);

impl<T> Future for Pending<T> {
    type Output = Result<T, Error>;

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        self.0.poll_unpin(cx).map(|result| {
            result.unwrap_or_else(|_| {
                Err(Error::new(
                    ErrorKind::Faulted,
                    "custody abandoned the request before it completed",
                ))
            })
        })
    }
}

pub struct Custody<P: Platform> {
    shared: Arc<Shared<P>>,
}

impl<P> Custody<P>
where
    P: Platform + Send + Sync + 'static,
    P::Anchor: Send + 'static,
{
    /// `root` holds one output directory per handle. Every task, including
    /// the exit-notice pump, runs on `spawner`.
    pub fn new(
        root: impl Into<PathBuf>,
        platform: P,
        clock: Arc<dyn Clock>,
        spawner: Arc<dyn Spawn + Send + Sync>,
    ) -> io::Result<Self> {
        let root = root.into();
        if root.to_str().is_none_or(|root| root.trim().is_empty()) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "custody output root must be a non-blank UTF-8 path",
            ));
        }
        DirBuilder::new()
            .recursive(true)
            .mode(0o755)
            .create(&root)
            .map_err(|e| io::Error::new(e.kind(), format!("create custody output root: {e}")))?;
        let (notices, mut received) = mpsc::unbounded::<Notice<P>>();
        let shared = Arc::new(Shared {
            platform,
            clock,
            spawner,
            root,
            notices,
            ledger: Mutex::new(Ledger {
                rows: HashMap::new(),
                reservations: HashMap::new(),
                unobserved: BTreeSet::new(),
                closed: false,
            }),
            fault: Mutex::new(None),
        });
        // One task handles every exit notice and, while any child's exit
        // observation has failed, polls those children too.
        shared.spawn(async move {
            let mut tick = Fuse::terminated();
            loop {
                let shared = select_biased! {
                    notice = received.next() => {
                        let Some(Notice { shared, handle, result }) = notice else { break };
                        let _ = shared.contain(|| shared.run(shared.observed(&handle, result)));
                        shared
                    }
                    shared = tick => {
                        let shared: Arc<Shared<P>> = shared;
                        let _ = shared.contain(|| shared.poll_unobserved());
                        shared
                    }
                    complete => break,
                };
                // The notification owns the wait obligation even if the last
                // external handle vanished. On observer failure the poll timer
                // takes over that obligation until the anchor can be reaped.
                if tick.is_terminated() && !shared.ledger().unobserved.is_empty() {
                    tick = shared
                        .clock
                        .sleep(UNOBSERVED_POLL)
                        .map(move |()| shared)
                        .fuse();
                }
            }
        });
        Ok(Self { shared })
    }

    /// `env` is consulted only by `process.launch`.
    pub fn request(&self, operation: &str, payload: &[u8], env: &Env) -> Reply {
        self.shared
            .contain(|| self.shared.dispatch(operation, payload, env))
            .unwrap_or_else(|error| Reply::Ready(Err(error)))
    }

    /// Refuse further launches, cancel every live tree with the reason
    /// `Botlake shutdown` and wait for each terminal fact. Idempotent.
    pub fn shutdown(&self) -> Pending<()> {
        self.shared
            .contain(|| self.shared.shutdown())
            .unwrap_or_else(|error| {
                let (tx, rx) = oneshot::channel();
                let _ = tx.send(Err(error));
                Pending(rx)
            })
    }

    /// Nonterminal records, sorted by handle.
    pub fn active_processes(&self) -> Vec<ActiveProcess> {
        let ledger = self.shared.ledger();
        let mut active: Vec<_> = ledger
            .rows
            .values()
            .filter(|row| row.record.phase != Phase::Terminal)
            .map(|row| ActiveProcess {
                handle: row.record.handle.clone(),
                owner: row.record.owner.clone(),
                key: row.record.key.clone(),
            })
            .collect();
        active.sort_by(|a, b| a.handle.cmp(&b.handle));
        active
    }

    /// Fatal exit: fence launches and report nonterminal handles, without signalling any tree.
    /// Launch holds this same lock from admission through spawn and row publication, including
    /// launches already submitted to the native executor when the supervisor began reporting.
    pub fn seal_and_list_live(&self) -> Vec<LiveHandle> {
        let mut ledger = self.shared.ledger();
        ledger.closed = true;
        let mut live: Vec<_> = ledger
            .rows
            .values()
            .filter(|row| row.record.phase != Phase::Terminal)
            .map(|row| LiveHandle {
                handle: row.record.handle.clone(),
                owner: row.record.owner.clone(),
                key: row.record.key.clone(),
                pid: row.leader_pid,
                pgid: row.leader_pid,
                stdout_path: row.record.output.stdout_ref.clone(),
                stderr_path: row.record.output.stderr_ref.clone(),
            })
            .collect();
        live.sort_by(|a, b| a.handle.cmp(&b.handle));
        live
    }

    /// Why this instance refuses launches, if it does.
    pub fn fault(&self) -> Option<String> {
        self.shared.fault()
    }
}

struct Notice<P: Platform> {
    shared: Arc<Shared<P>>,
    handle: String,
    result: io::Result<()>,
}

struct Shared<P: Platform> {
    platform: P,
    clock: Arc<dyn Clock>,
    spawner: Arc<dyn Spawn + Send + Sync>,
    root: PathBuf,
    notices: mpsc::UnboundedSender<Notice<P>>,
    ledger: Mutex<Ledger<P::Anchor>>,
    fault: Mutex<Option<String>>,
}

struct Ledger<A> {
    rows: HashMap<String, Row<A>>,
    /// Survives acknowledgement as a tombstone.
    reservations: HashMap<(String, String), String>,
    /// Children whose exit observation failed, polled by the pump.
    unobserved: BTreeSet<String>,
    closed: bool,
}

struct Row<A> {
    record: Record,
    spec: LaunchSpec,
    leader: Leader<A>,
    /// Diagnostic ID retained even when cleanup or reaping owns the anchor.
    leader_pid: Option<libc::pid_t>,
    /// The observer's verdict: exit seen (still unreaped) or observation failed.
    notice: Option<io::Result<()>>,
    cancel: Option<Cancel>,
    anomalies: Vec<String>,
    /// Fired at terminal publication with the anomalies, so waiters keep them
    /// even if the record is acknowledged first.
    done: Event<Vec<String>>,
}

/// Whoever holds the anchor is the only party that may signal, scan or reap,
/// so a PGID is never used after its anchor is released.
enum Leader<A> {
    Held(A),
    /// Lent to the process-tree cleanup, which always hands it back.
    Signalling,
    /// Claimed to collect the wait status; nothing may signal any more.
    Reaping,
    /// Reaped, lost or never spawned.
    Released,
}

struct Cancel {
    reason: String,
    outcome: Option<Outcome>,
    /// Fired when the cleanup hands the leader back, with its error if any.
    cleaned: Event<Option<String>>,
}

struct Outcome {
    stop: Stop,
    error: Option<String>,
    /// The cleanup never finished; the next cancel or shutdown restarts it.
    abandoned: bool,
}

/// A cleanup failure, formatted before the anchor leaves its loan.
enum Failure {
    Lost(String),
    Abandoned,
    Other(String),
}

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        if is_lost(&error) {
            Self::Lost(error.to_string())
        } else {
            Self::Other(error.to_string())
        }
    }
}

/// Work to start once the ledger lock is released.
enum Next<A> {
    Nothing,
    /// Collect the observed exit; this cannot block.
    Reap(String, A),
}

struct Event<T> {
    tx: Option<oneshot::Sender<T>>,
    rx: SharedFuture<oneshot::Receiver<T>>,
}

impl<T: Clone + Send + Sync + 'static> Event<T> {
    fn new() -> Self {
        let (tx, rx) = oneshot::channel();
        Self {
            tx: Some(tx),
            rx: rx.shared(),
        }
    }

    fn fire(&mut self, value: T) {
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(value);
        }
    }

    /// `None` only if the event was dropped unfired.
    fn wait(&self) -> impl Future<Output = Option<T>> + Send + 'static {
        self.rx.clone().map(Result::ok)
    }
}

/// The cleanup task's loan of the leader. Dropped without being returned (a
/// panic, or an executor that refused or discarded the task), it hands the
/// still-unreaped leader back with an abandoned cleanup.
struct Loan<P: Platform + Send + Sync + 'static>
where
    P::Anchor: Send + 'static,
{
    shared: Arc<Shared<P>>,
    handle: String,
    anchor: Option<P::Anchor>,
}

impl<P: Platform + Send + Sync + 'static> Drop for Loan<P>
where
    P::Anchor: Send + 'static,
{
    fn drop(&mut self) {
        if let Some(anchor) = self.anchor.take() {
            let next = self
                .shared
                .cleaned(&self.handle, anchor, Err(Failure::Abandoned));
            self.shared.run(next);
        }
    }
}

impl<A> Ledger<A> {
    fn owned(&mut self, owner: &str, handle: &str) -> Result<&mut Row<A>, Error> {
        let row = self.rows.get_mut(handle).ok_or_else(|| unknown(handle))?;
        if row.record.owner != owner {
            return Err(Error::new(
                ErrorKind::DifferentOwner,
                "custody handle belongs to a different owner",
            ));
        }
        Ok(row)
    }
}

impl<A> Row<A> {
    fn terminalize(&mut self, exit: ExitResult, certain: bool) {
        self.leader = Leader::Released;
        self.record.phase = Phase::Terminal;
        match &self.cancel {
            Some(cancel) => {
                let stop = match &cancel.outcome {
                    Some(outcome) if certain => outcome.stop,
                    _ => Stop::Uncertain,
                };
                self.record.exit = None;
                self.record.cancellation = Some(CancellationResult {
                    reason: cancel.reason.clone(),
                    stop,
                    observed_exit: Some(exit),
                });
            }
            None => self.record.exit = Some(exit),
        }
        self.done.fire(self.anomalies.clone());
    }

    /// Fence the handle: without the wait status nothing may be signalled.
    fn lose(&mut self, error: &str) {
        self.anomalies.push(format!("wait status lost: {error}"));
        self.terminalize(ExitResult::unknown(), false);
    }

    fn cleanup_error(&self) -> Option<&str> {
        self.cancel.as_ref()?.outcome.as_ref()?.error.as_deref()
    }

    /// An abandoned cleanup handed back a live leader: escalate again.
    fn retry_cleanup(&self) -> bool {
        matches!(self.leader, Leader::Held(_))
            && self
                .cancel
                .as_ref()
                .and_then(|cancel| cancel.outcome.as_ref())
                .is_some_and(|outcome| outcome.abandoned)
    }
}

impl<P> Shared<P>
where
    P: Platform + Send + Sync + 'static,
    P::Anchor: Send + 'static,
{
    fn ledger(&self) -> MutexGuard<'_, Ledger<P::Anchor>> {
        // A poisoned ledger stays readable; `fault` makes launches refuse.
        self.ledger.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn fault(&self) -> Option<String> {
        let fault = self.fault.lock().unwrap_or_else(PoisonError::into_inner);
        fault
            .clone()
            .or_else(|| {
                self.ledger
                    .is_poisoned()
                    .then(|| "custody ledger lock poisoned".into())
            })
            .or_else(|| self.platform.fault())
    }

    fn faulted(&self, panic: &(dyn Any + Send)) -> Error {
        let detail = panic
            .downcast_ref::<&str>()
            .map(|text| text.to_string())
            .or_else(|| panic.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "non-string panic payload".into());
        let message = format!("custody faulted by a panic: {detail}");
        eprintln!("custody: {message}");
        self.fault
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get_or_insert(message.clone());
        Error::new(ErrorKind::Faulted, message)
    }

    fn contain<T>(&self, f: impl FnOnce() -> T) -> Result<T, Error> {
        catch_unwind(AssertUnwindSafe(f)).map_err(|panic| self.faulted(&*panic))
    }

    /// Never call with the ledger lock held: a refused task is dropped here,
    /// and dropping a cleanup task takes the lock.
    fn spawn(self: &Arc<Self>, task: impl Future<Output = ()> + Send + 'static) {
        // Weak, so the long-lived pump does not keep the ledger alive.
        let shared: Weak<Self> = Arc::downgrade(self);
        let task = AssertUnwindSafe(task).catch_unwind().map(move |result| {
            if let (Err(panic), Some(shared)) = (result, shared.upgrade()) {
                shared.faulted(&*panic);
            }
        });
        if let Err(error) = self.spawner.spawn(task) {
            self.faulted(&format!("custody executor refused a task: {error}"));
        }
    }

    fn reply<T: Send + 'static>(
        self: &Arc<Self>,
        task: impl Future<Output = Result<T, Error>> + Send + 'static,
    ) -> Pending<T> {
        let (tx, rx) = oneshot::channel();
        self.spawn(async move {
            let _ = tx.send(task.await);
        });
        Pending(rx)
    }

    fn dispatch(self: &Arc<Self>, operation: &str, payload: &[u8], env: &Env) -> Reply {
        let request = |message: String| Error::new(ErrorKind::Request, message);
        Reply::Ready(match operation {
            "process.launch" => spec::launch(payload)
                .map_err(request)
                .and_then(|launch| self.launch(launch, env)),
            "process.get" => spec::handle(payload)
                .map_err(request)
                .and_then(|handle| self.record(&handle))
                .map(|record| go::json(&record)),
            "process.list-owned" => spec::owner(payload)
                .map_err(request)
                .map(|owner| self.list_owned(&owner)),
            "process.cancel" => {
                return match spec::owned_handle(payload) {
                    Ok((owner, handle)) => self.cancel(owner, handle),
                    Err(message) => Reply::Ready(Err(request(message))),
                };
            }
            "process.acknowledge" => spec::owned_handle(payload)
                .map_err(request)
                .and_then(|(owner, handle)| self.acknowledge(&owner, &handle))
                .map(|()| go::json(&serde_json::json!({ "acknowledged": true }))),
            _ => Err(request("unknown process operation".into())),
        })
    }

    fn launch(self: &Arc<Self>, launch: spec::Launch, env: &Env) -> Result<Vec<u8>, Error> {
        let spec::Launch { owner, key, spec } = launch;
        if owner.trim().is_empty() || key.trim().is_empty() {
            return Err(Error::new(
                ErrorKind::Request,
                "custody owner and key must not be blank",
            ));
        }
        match fs::metadata(&spec.cwd) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => {
                return Err(Error::new(
                    ErrorKind::Request,
                    "launch spec cwd must be a directory",
                ));
            }
            Err(e) => {
                return Err(Error::new(
                    ErrorKind::Request,
                    format!(
                        "launch spec cwd is unavailable: stat {}: {}",
                        spec.cwd,
                        go::error_text(&e)
                    ),
                ));
            }
        }
        let mut ledger = self.ledger();
        // Checked under the lock, so no launch slips in behind a faulting one.
        if let Some(fault) = self.fault() {
            return Err(Error::new(
                ErrorKind::Faulted,
                format!("custody refuses launches: {fault}"),
            ));
        }
        if ledger.closed {
            return Err(Error::new(ErrorKind::Closed, "custody service is closed"));
        }
        let reservation = (owner, key);
        if let Some(handle) = ledger.reservations.get(&reservation) {
            let (owner, key) = (go::quote(&reservation.0), go::quote(&reservation.1));
            return match ledger.rows.get(handle) {
                None => Err(Error::new(
                    ErrorKind::Acknowledged,
                    format!(
                        "custody key {key} for owner {owner} was already acknowledged and cannot be relaunched"
                    ),
                )),
                Some(row) if row.spec != spec => Err(Error::new(
                    ErrorKind::Conflict,
                    format!(
                        "custody key {key} for owner {owner} was already reserved with a different launch spec"
                    ),
                )),
                Some(row) => Ok(go::json(&row.record)),
            };
        }
        let io = |context: &str, e: io::Error| {
            Error::new(ErrorKind::Io, format!("{context}: {}", go::error_text(&e)))
        };
        let handle = new_handle().map_err(|e| io("allocate custody handle", e))?;
        let dir = self.root.join(&handle);
        DirBuilder::new()
            .recursive(true)
            .mode(0o755)
            .create(&dir)
            .map_err(|e| io("create custody output directory", e))?;
        let open = |name: &str| {
            let path = dir.join(name);
            OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(&path)
                .map(|file| (file, utf8(path)))
        };
        let (stdout, stdout_ref) =
            open("stdout.log").map_err(|e| io("create custody stdout", e))?;
        let (stderr, stderr_ref) =
            open("stderr.log").map_err(|e| io("create custody stderr", e))?;
        let mut record = Record {
            handle: handle.clone(),
            owner: reservation.0.clone(),
            key: reservation.1.clone(),
            phase: Phase::Starting,
            output: OutputRefs {
                stdout_ref,
                stderr_ref,
            },
            exit: None,
            cancellation: None,
            launch_failure: None,
        };
        let mut child_env = env.clone();
        child_env.extend(spec.env.iter().map(|(k, v)| (k.into(), v.into())));
        let spawn = SpawnSpec {
            argv: spec.argv.iter().map(Into::into).collect(),
            env: child_env,
            cwd: spec.cwd.clone().into(),
            stdin: spec.stdin.clone().unwrap_or_default().into_bytes(),
        };
        let shared = Arc::clone(self);
        let noticed = handle.clone();
        let notify: ExitNotice = Box::new(move |result| {
            let notices = shared.notices.clone();
            let _ = notices.unbounded_send(Notice {
                shared,
                handle: noticed,
                result,
            });
        });
        let mut done = Event::new();
        let fds = [(stdout.as_fd(), 1), (stderr.as_fd(), 2)];
        let (leader, leader_pid, reply) = match self.platform.spawn(&spawn, &fds, notify) {
            Ok(anchor) => {
                let pid = self.platform.leader_pid(&anchor);
                let reply = record.clone();
                record.phase = Phase::Running;
                (Leader::Held(anchor), Some(pid), reply)
            }
            Err(e) => {
                record.phase = Phase::Terminal;
                record.launch_failure = Some(LaunchFailure {
                    message: e.to_string(),
                });
                done.fire(Vec::new());
                (Leader::Released, None, record.clone())
            }
        };
        ledger.rows.insert(
            handle.clone(),
            Row {
                record,
                spec,
                leader,
                leader_pid,
                notice: None,
                cancel: None,
                anomalies: Vec::new(),
                done,
            },
        );
        ledger.reservations.insert(reservation, handle);
        Ok(go::json(&reply))
    }

    fn record(&self, handle: &str) -> Result<Record, Error> {
        let ledger = self.ledger();
        let row = ledger.rows.get(handle).ok_or_else(|| unknown(handle))?;
        Ok(row.record.clone())
    }

    fn list_owned(&self, owner: &str) -> Vec<u8> {
        let ledger = self.ledger();
        let mut records: Vec<_> = ledger
            .rows
            .values()
            .map(|row| &row.record)
            .filter(|record| record.owner == owner)
            .collect();
        records.sort_by(|a, b| a.handle.cmp(&b.handle));
        go::json(&records)
    }

    fn cancel(self: &Arc<Self>, owner: String, handle: String) -> Reply {
        let mut ledger = self.ledger();
        let row = match ledger.owned(&owner, &handle) {
            Ok(row) => row,
            Err(error) => return Reply::Ready(Err(error)),
        };
        if row.record.phase == Phase::Terminal {
            return Reply::Ready(match row.cleanup_error() {
                Some(error) => Err(cleanup_failed(&handle, error)),
                None => Ok(go::json(&row.record)),
            });
        }
        let done = row.done.wait();
        let shared = Arc::clone(self);
        if row.cancel.is_none() && matches!(row.leader, Leader::Reaping) {
            // Ordinary exit won: wait for that fact instead of signalling.
            drop(ledger);
            return Reply::Later(self.reply(async move {
                if within(&*shared.clock, SETTLE, done).await.is_none() {
                    return Err(Error::new(
                        ErrorKind::Cleanup,
                        format!(
                            "custody process for handle {} did not finish reaping",
                            go::quote(&handle)
                        ),
                    ));
                }
                shared.record(&handle).map(|record| go::json(&record))
            }));
        }
        let joined = row.cancel.is_some() && !row.retry_cleanup();
        let loan = (!joined).then(|| self.start_cancel(&handle, row, OWNER_REASON));
        let cleaned = row
            .cancel
            .as_ref()
            .map(|cancel| cancel.cleaned.wait())
            .expect("a cancelled row records its cancellation");
        drop(ledger);
        if let Some(loan) = loan {
            self.escalate(loan);
        }
        Reply::Later(self.reply(async move {
            let cleaned = if joined {
                let Some(cleaned) = within(&*shared.clock, SETTLE, cleaned).await else {
                    return Err(Error::new(
                        ErrorKind::Cleanup,
                        format!(
                            "cancel custody process group for handle {} did not finish",
                            go::quote(&handle)
                        ),
                    ));
                };
                cleaned
            } else {
                cleaned.await
            };
            if let Some(error) = cleaned.unwrap_or_else(|| Some(ABANDONED.into())) {
                return Err(cleanup_failed(&handle, &error));
            }
            if within(&*shared.clock, SETTLE, done).await.is_none() {
                return Err(Error::new(
                    ErrorKind::Cleanup,
                    format!(
                        "custody process for handle {} did not publish terminal evidence",
                        go::quote(&handle)
                    ),
                ));
            }
            shared.record(&handle).map(|record| go::json(&record))
        }))
    }

    /// Mark the row cancelled (keeping the reason of an abandoned attempt)
    /// and take its leader. The caller holds the lock and passes the loan to
    /// `escalate` after releasing it.
    fn start_cancel(
        self: &Arc<Self>,
        handle: &str,
        row: &mut Row<P::Anchor>,
        reason: &str,
    ) -> Loan<P> {
        let reason = row
            .cancel
            .take()
            .map_or_else(|| reason.to_owned(), |cancel| cancel.reason);
        row.cancel = Some(Cancel {
            reason,
            outcome: None,
            cleaned: Event::new(),
        });
        let Leader::Held(anchor) = mem::replace(&mut row.leader, Leader::Signalling) else {
            unreachable!("only a row holding its leader starts a cleanup");
        };
        Loan {
            shared: Arc::clone(self),
            handle: handle.into(),
            anchor: Some(anchor),
        }
    }

    fn escalate(self: &Arc<Self>, mut loan: Loan<P>) {
        let shared = Arc::clone(self);
        self.spawn(async move {
            let anchor = loan.anchor.as_mut().expect("a fresh loan holds its anchor");
            let stopped = escalate(&shared.platform, &*shared.clock, anchor)
                .await
                .map_err(Failure::from);
            let anchor = loan.anchor.take().expect("returned once");
            let next = shared.cleaned(&loan.handle, anchor, stopped);
            shared.run(next);
        });
    }

    fn cleaned(
        &self,
        handle: &str,
        anchor: P::Anchor,
        stopped: Result<Stop, Failure>,
    ) -> Next<P::Anchor> {
        let mut ledger = self.ledger();
        let row = ledger
            .rows
            .get_mut(handle)
            .expect("a row under cleanup is not terminal, so not acknowledged");
        let cancel = row
            .cancel
            .as_mut()
            .expect("cleanup runs for a cancellation");
        let (stop, error, abandoned, lost) = match stopped {
            Ok(stop) => (stop, None, false, None),
            Err(Failure::Lost(e)) => (Stop::Uncertain, Some(e.clone()), false, Some(e)),
            Err(Failure::Abandoned) => (Stop::Uncertain, Some(ABANDONED.into()), true, None),
            Err(Failure::Other(e)) => (Stop::Uncertain, Some(e), false, None),
        };
        cancel.outcome = Some(Outcome {
            stop,
            error: error.clone(),
            abandoned,
        });
        cancel.cleaned.fire(error);
        let notice_lost = match &row.notice {
            Some(Err(e)) if is_lost(e) => Some(e.to_string()),
            _ => None,
        };
        if let Some(lost) = lost.or(notice_lost) {
            drop(anchor);
            row.lose(&lost);
            return Next::Nothing;
        }
        if let Some(Ok(())) = row.notice {
            row.leader = Leader::Reaping;
            return Next::Reap(handle.into(), anchor);
        }
        // Still running after an uncertain stop, or unobserved: its exit
        // notice or the unobserved poll reaps it.
        row.leader = Leader::Held(anchor);
        Next::Nothing
    }

    fn observed(&self, handle: &str, result: io::Result<()>) -> Next<P::Anchor> {
        let mut ledger = self.ledger();
        let ledger = &mut *ledger;
        let Some(row) = ledger.rows.get_mut(handle) else {
            return Next::Nothing;
        };
        if row.record.phase == Phase::Terminal {
            return Next::Nothing;
        }
        let failure = result.as_ref().err().map(|e| (is_lost(e), e.to_string()));
        row.notice = Some(result);
        match failure {
            Some((true, lost)) => match mem::replace(&mut row.leader, Leader::Released) {
                Leader::Held(anchor) => {
                    drop(anchor);
                    row.lose(&lost);
                    Next::Nothing
                }
                // The cleanup fences the handle when it hands the leader back.
                other => {
                    row.leader = other;
                    Next::Nothing
                }
            },
            Some((false, failed)) => {
                row.anomalies
                    .push(format!("exit observation failed: {failed}"));
                ledger.unobserved.insert(handle.into());
                Next::Nothing
            }
            None => match mem::replace(&mut row.leader, Leader::Released) {
                // Claim the reap under the lock so no cancel can signal a
                // group whose leader is being released.
                Leader::Held(anchor) => {
                    row.leader = Leader::Reaping;
                    Next::Reap(handle.into(), anchor)
                }
                // The cleanup reaps when it hands the leader back.
                other => {
                    row.leader = other;
                    Next::Nothing
                }
            },
        }
    }

    /// Peek at children whose exit notice failed, reaping those that exited.
    /// Only the anchor holder may peek, so a cleanup in flight defers it.
    fn poll_unobserved(self: &Arc<Self>) {
        let mut reaps = Vec::new();
        let mut ledger = self.ledger();
        let ledger_ref = &mut *ledger;
        ledger_ref.unobserved.retain(|handle| {
            let Some(row) = ledger_ref.rows.get_mut(handle) else {
                return false;
            };
            let exited = match &row.leader {
                Leader::Held(anchor) => self.platform.exited(anchor),
                Leader::Signalling => return true,
                Leader::Reaping | Leader::Released => return false,
            };
            match exited {
                Ok(false) => true,
                Ok(true) => {
                    let Leader::Held(anchor) = mem::replace(&mut row.leader, Leader::Reaping)
                    else {
                        unreachable!("matched above");
                    };
                    reaps.push(Next::Reap(handle.clone(), anchor));
                    false
                }
                Err(e) if is_lost(&e) => {
                    row.leader = Leader::Released;
                    row.lose(&e.to_string());
                    false
                }
                Err(_) => true,
            }
        });
        drop(ledger);
        for reap in reaps {
            self.run(reap);
        }
    }

    fn run(&self, next: Next<P::Anchor>) {
        if let Next::Reap(handle, anchor) = next {
            let exit = catch_unwind(AssertUnwindSafe(|| self.platform.reap(anchor)))
                .unwrap_or_else(|panic| Err(io::Error::other(self.faulted(&*panic).message)));
            self.reaped(&handle, exit);
        }
    }

    fn reaped(&self, handle: &str, exit: io::Result<Exit>) {
        let mut ledger = self.ledger();
        let row = ledger
            .rows
            .get_mut(handle)
            .expect("a reaping row is not terminal, so not acknowledged");
        match exit {
            Ok(Exit { code, signal }) => row.terminalize(ExitResult { code, signal }, true),
            Err(e) if is_lost(&e) => row.lose(&e.to_string()),
            Err(e) => {
                row.anomalies.push(format!("reap failed: {e}"));
                row.terminalize(ExitResult::unknown(), true);
            }
        }
    }

    fn acknowledge(&self, owner: &str, handle: &str) -> Result<(), Error> {
        let mut ledger = self.ledger();
        let row = ledger.owned(owner, handle)?;
        if row.record.phase != Phase::Terminal {
            return Err(Error::new(
                ErrorKind::NotTerminal,
                "custody handle is not terminal",
            ));
        }
        let dir = Path::new(&row.record.output.stdout_ref)
            .parent()
            .expect("output refs live in a per-handle directory");
        match fs::remove_dir_all(dir) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => {
                return Err(Error::new(
                    ErrorKind::Io,
                    format!("remove custody output directory: {}", go::error_text(&e)),
                ));
            }
            _ => {}
        }
        ledger.rows.remove(handle);
        Ok(())
    }

    fn shutdown(self: &Arc<Self>) -> Pending<()> {
        let mut ledger = self.ledger();
        ledger.closed = true;
        let mut live: Vec<_> = ledger
            .rows
            .iter()
            .filter(|(_, row)| row.record.phase != Phase::Terminal)
            .map(|(handle, _)| handle.clone())
            .collect();
        live.sort();
        let mut loans = Vec::new();
        let mut trees = Vec::new();
        let mut settles = Vec::new();
        for handle in live {
            let row = ledger.rows.get_mut(&handle).expect("listed above");
            let unclaimed = row.cancel.is_none() && !matches!(row.leader, Leader::Reaping);
            if unclaimed || row.retry_cleanup() {
                loans.push(self.start_cancel(&handle, row, SHUTDOWN_REASON));
            }
            if let Some(cancel) = &row.cancel {
                trees.push((handle.clone(), cancel.cleaned.wait()));
            }
            settles.push((handle, row.done.wait()));
        }
        drop(ledger);
        for loan in loans {
            self.escalate(loan);
        }
        let shared = Arc::clone(self);
        self.reply(async move {
            let mut failures = Vec::new();
            for (handle, cleaned) in trees {
                if let Some(error) = cleaned.await.unwrap_or_else(|| Some(ABANDONED.into())) {
                    failures.push(format!(
                        "custody handle {} process-tree cleanup failed: {error}",
                        go::quote(&handle)
                    ));
                }
            }
            let deadline = shared.clock.now() + SETTLE;
            for (handle, done) in settles {
                let remaining = deadline.saturating_duration_since(shared.clock.now());
                match within(&*shared.clock, remaining, done).await.flatten() {
                    None => failures.push(format!(
                        "custody handle {} did not terminalize before shutdown deadline",
                        go::quote(&handle)
                    )),
                    Some(anomalies) if !anomalies.is_empty() => failures.push(format!(
                        "custody handle {} wait failed: {}",
                        go::quote(&handle),
                        anomalies.join("; ")
                    )),
                    Some(_) => {}
                }
            }
            if failures.is_empty() {
                Ok(())
            } else {
                Err(Error::new(ErrorKind::Cleanup, failures.join("\n")))
            }
        })
    }
}

/// TERM, up to 2 s for the group to empty, KILL, up to 2 s again. The anchor
/// keeps the PGID from being recycled throughout.
async fn escalate<P: Platform>(
    platform: &P,
    clock: &dyn Clock,
    anchor: &mut P::Anchor,
) -> io::Result<Stop> {
    for (signal, name, stop) in [
        (libc::SIGTERM, "SIGTERM", Stop::Graceful),
        (libc::SIGKILL, "SIGKILL", Stop::Forced),
    ] {
        match platform.signal(anchor, signal) {
            Err(e) if e.raw_os_error() == Some(libc::ESRCH) => {}
            Err(e) if is_lost(&e) => return Err(e),
            Err(e) => {
                return Err(io::Error::new(
                    e.kind(),
                    format!("signal process group with {name}: {}", go::error_text(&e)),
                ));
            }
            Ok(()) => {}
        }
        let deadline = clock.now() + GRACE;
        loop {
            if platform.members(anchor)? == 0 {
                return Ok(stop);
            }
            let now = clock.now();
            if now >= deadline {
                break;
            }
            clock.sleep((deadline - now).min(POLL)).await;
        }
    }
    Err(io::Error::other("process group survived SIGKILL"))
}

/// `None` if `limit` passed first.
async fn within<T>(
    clock: &dyn Clock,
    limit: Duration,
    event: impl Future<Output = T>,
) -> Option<T> {
    let timeout = clock.sleep(limit);
    select_biased! {
        value = event.fuse() => Some(value),
        () = timeout.fuse() => None,
    }
}

fn is_lost(error: &io::Error) -> bool {
    error.raw_os_error() == Some(libc::ECHILD)
}

fn unknown(handle: &str) -> Error {
    Error::new(
        ErrorKind::UnknownHandle,
        format!("unknown custody handle {}", go::quote(handle)),
    )
}

fn cleanup_failed(handle: &str, error: &str) -> Error {
    Error::new(
        ErrorKind::Cleanup,
        format!(
            "cancel custody process group for handle {}: {error}",
            go::quote(handle)
        ),
    )
}

fn utf8(path: PathBuf) -> String {
    path.into_os_string()
        .into_string()
        .expect("the custody root is UTF-8 and handles are hex")
}

fn new_handle() -> io::Result<String> {
    let mut bytes = [0u8; 16];
    if unsafe { libc::getentropy(bytes.as_mut_ptr().cast(), bytes.len()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(bytes
        .iter()
        .fold("process-".to_owned(), |mut handle, byte| {
            handle.push_str(&format!("{byte:02x}"));
            handle
        }))
}

#[cfg(test)]
mod tests;
