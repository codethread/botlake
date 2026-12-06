//! The custody ledger: reservations, records, tombstones and the cancel/reap
//! fence of Go's `process.Custody`, on top of the platform trait.
//!
//! # Execution contract
//!
//! [`Custody::call`] takes a `process.*` operation name and its payload bytes
//! and returns a [`Reply`]:
//!
//! - `process.launch`, `process.get`, `process.list-owned` and
//!   `process.acknowledge` are always [`Reply::Ready`]. They take the ledger
//!   lock only for bounded work: map updates, creating or removing one output
//!   directory, and one `posix_spawn`.
//! - `process.cancel` is `Ready` when the answer is already known (a rejected
//!   request or a terminal record) and otherwise [`Reply::Later`]. The TERM,
//!   grace, KILL, grace escalation runs as a task on the caller-supplied
//!   executor and keeps running if the `Pending` is dropped.
//! - [`Custody::shutdown`] always completes later.
//!
//! Waiting never holds a thread or the ledger lock. Exit notices from the
//! platform observer are queued to one task that claims and reaps; reaping a
//! child whose exit has been observed does not block. Timers come from the
//! [`Clock`]. The only thread custody may start is for a child whose exit
//! observation failed: the leader may still be running, so it is reaped on a
//! dedicated thread and the failure is retained as a wait anomaly.
//!
//! A panic inside custody is contained at [`Custody::call`],
//! [`Custody::shutdown`] and in every task. It faults the instance: launches
//! are refused and [`Custody::fault`] reports it. Existing children are left
//! running and remain observable and cancellable.
mod clock;
mod record;
mod spec;

pub use clock::{Clock, SystemClock};
pub use record::{
    ActiveProcess, CancellationResult, ExitResult, LaunchFailure, OutputRefs, Phase, Record, Stop,
};
pub use spec::LaunchSpec;

use crate::go;
use crate::platform::{Exit, ExitNotice, Platform, SpawnSpec};
use futures_channel::{mpsc, oneshot};
use futures_util::future::{FutureExt, Shared as SharedFuture};
use futures_util::task::{Spawn, SpawnExt};
use futures_util::{StreamExt, select_biased};
use std::any::Any;
use std::collections::{BTreeMap, HashMap};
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
use std::thread;
use std::time::Duration;

/// The supervisor's environment, passed on every launch because JavaScript's
/// view may differ from the C environment.
pub type Env = BTreeMap<OsString, OsString>;

const GRACE: Duration = Duration::from_secs(2);
const POLL: Duration = Duration::from_millis(10);
const SETTLE: Duration = Duration::from_secs(5);
const OWNER_REASON: &str = "cancelled by owner";
const SHUTDOWN_REASON: &str = "Botlake shutdown";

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
        let (notices, mut received) = mpsc::unbounded::<(String, io::Result<()>)>();
        let shared = Arc::new(Shared {
            platform,
            clock,
            spawner,
            root,
            notices,
            ledger: Mutex::new(Ledger {
                rows: HashMap::new(),
                reservations: HashMap::new(),
                closed: false,
            }),
            fault: Mutex::new(None),
        });
        let pump = Arc::downgrade(&shared);
        shared.spawn(async move {
            while let Some((handle, result)) = received.next().await {
                let Some(shared) = pump.upgrade() else { break };
                let _ = shared.contain(|| {
                    let next = shared.observed(&handle, result);
                    shared.run(next);
                });
            }
        });
        Ok(Self { shared })
    }

    /// `env` is consulted only by `process.launch`.
    pub fn call(&self, operation: &str, payload: &[u8], env: &Env) -> Reply {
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

    /// Why this instance refuses launches, if it does.
    pub fn fault(&self) -> Option<String> {
        self.shared.fault()
    }
}

struct Shared<P: Platform> {
    platform: P,
    clock: Arc<dyn Clock>,
    spawner: Arc<dyn Spawn + Send + Sync>,
    root: PathBuf,
    notices: mpsc::UnboundedSender<(String, io::Result<()>)>,
    ledger: Mutex<Ledger<P::Anchor>>,
    fault: Mutex<Option<String>>,
}

struct Ledger<A> {
    rows: HashMap<String, Row<A>>,
    /// Survives acknowledgement as a tombstone.
    reservations: HashMap<(String, String), String>,
    closed: bool,
}

struct Row<A> {
    record: Record,
    spec: LaunchSpec,
    leader: Leader<A>,
    /// The observer's verdict: exit seen (still unreaped) or observation failed.
    notice: Option<io::Result<()>>,
    cancel: Option<Cancel>,
    anomalies: Vec<String>,
    done: Event,
}

/// Whoever holds the anchor is the only party that may signal, scan or reap,
/// so a PGID is never used after its anchor is released.
enum Leader<A> {
    Held(A),
    /// Lent to the process-tree cleanup.
    Signalling,
    /// Claimed to collect the wait status; cancel waits for `done`.
    Reaping,
    /// Reaped, lost or never spawned.
    Released,
}

struct Cancel {
    reason: String,
    outcome: Option<Outcome>,
    /// Resolves when the cleanup task reports, or is dropped by a panic.
    cleaned: SharedFuture<oneshot::Receiver<()>>,
}

struct Outcome {
    stop: Stop,
    error: Option<String>,
}

/// After the ledger lock is released: reap this anchor. `observed` means the
/// exit was seen, so reaping cannot block.
enum Next<A> {
    Nothing,
    Reap(String, A, bool),
}

struct Event {
    tx: Option<oneshot::Sender<()>>,
    rx: SharedFuture<oneshot::Receiver<()>>,
}

impl Event {
    fn new() -> Self {
        let (tx, rx) = oneshot::channel();
        Self {
            tx: Some(tx),
            rx: rx.shared(),
        }
    }

    fn fire(&mut self) {
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(());
        }
    }

    fn wait(&self) -> impl Future<Output = ()> + Send + 'static {
        self.rx.clone().map(|_| ())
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
        self.done.fire();
    }

    /// Fence the handle: without the wait status nothing may be signalled.
    fn lose(&mut self, error: &io::Error) {
        self.anomalies.push(format!("wait status lost: {error}"));
        self.terminalize(ExitResult::unknown(), false);
    }

    fn cleanup_error(&self) -> Option<&str> {
        self.cancel.as_ref()?.outcome.as_ref()?.error.as_deref()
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
        fault.clone().or_else(|| {
            self.ledger
                .is_poisoned()
                .then(|| "custody ledger lock poisoned".into())
        })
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
        if let Some(fault) = self.fault() {
            return Err(Error::new(
                ErrorKind::Faulted,
                format!("custody refuses launches: {fault}"),
            ));
        }
        let mut ledger = self.ledger();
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
        let notices = self.notices.clone();
        let noticed = handle.clone();
        let notify: ExitNotice = Box::new(move |result| {
            let _ = notices.unbounded_send((noticed, result));
        });
        let mut done = Event::new();
        let fds = [(stdout.as_fd(), 1), (stderr.as_fd(), 2)];
        let (leader, reply) = match self.platform.spawn(&spawn, &fds, notify) {
            Ok(anchor) => {
                let reply = record.clone();
                record.phase = Phase::Running;
                (Leader::Held(anchor), reply)
            }
            Err(e) => {
                record.phase = Phase::Terminal;
                record.launch_failure = Some(LaunchFailure {
                    message: e.to_string(),
                });
                done.fire();
                (Leader::Released, record.clone())
            }
        };
        ledger.rows.insert(
            handle.clone(),
            Row {
                record,
                spec,
                leader,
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
        let shared = Arc::clone(self);
        if matches!(row.leader, Leader::Reaping) {
            // Ordinary exit won: wait for that fact instead of signalling.
            let done = row.done.wait();
            return Reply::Later(self.reply(async move {
                if !within(&*shared.clock, SETTLE, done).await {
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
        let joined = row.cancel.is_some();
        if !joined {
            self.start_cancel(&handle, row, OWNER_REASON);
        }
        let cleaned = row
            .cancel
            .as_ref()
            .map(|cancel| cancel.cleaned.clone().map(drop));
        let done = row.done.wait();
        drop(ledger);
        Reply::Later(self.reply(async move {
            let cleaned = cleaned.expect("a cancelled row records its cancellation");
            if !joined {
                cleaned.await;
            } else if !within(&*shared.clock, SETTLE, cleaned).await {
                return Err(Error::new(
                    ErrorKind::Cleanup,
                    format!(
                        "cancel custody process group for handle {} did not finish",
                        go::quote(&handle)
                    ),
                ));
            }
            if let Some(error) = shared.cleanup_error(&handle) {
                return Err(cleanup_failed(&handle, &error));
            }
            if !within(&*shared.clock, SETTLE, done).await {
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

    /// Lend the leader to a TERM-then-KILL task. The caller holds the lock.
    fn start_cancel(self: &Arc<Self>, handle: &str, row: &mut Row<P::Anchor>, reason: &str) {
        let (cleaned, reported) = oneshot::channel();
        row.cancel = Some(Cancel {
            reason: reason.into(),
            outcome: None,
            cleaned: reported.shared(),
        });
        let Leader::Held(mut anchor) = mem::replace(&mut row.leader, Leader::Signalling) else {
            unreachable!("an uncancelled, unclaimed nonterminal row holds its leader");
        };
        let shared = Arc::clone(self);
        let handle = handle.to_owned();
        self.spawn(async move {
            let stopped = escalate(&shared.platform, &*shared.clock, &mut anchor).await;
            let next = shared.cleaned(&handle, anchor, stopped, cleaned);
            shared.run(next);
        });
    }

    fn cleaned(
        &self,
        handle: &str,
        anchor: P::Anchor,
        stopped: io::Result<Stop>,
        cleaned: oneshot::Sender<()>,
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
        let (stop, error) = match stopped {
            Ok(stop) => (stop, None),
            Err(e) => (Stop::Uncertain, Some(e)),
        };
        cancel.outcome = Some(Outcome {
            stop,
            error: error.as_ref().map(ToString::to_string),
        });
        let _ = cleaned.send(());
        let lost = error
            .iter()
            .chain(row.notice.as_ref().and_then(|n| n.as_ref().err()))
            .find(|e| is_lost(e))
            .map(|e| io::Error::new(e.kind(), e.to_string()));
        if let Some(lost) = lost {
            drop(anchor);
            row.lose(&lost);
            return Next::Nothing;
        }
        match &row.notice {
            // Still running after an uncertain stop: its exit notice reaps.
            None => {
                row.leader = Leader::Held(anchor);
                Next::Nothing
            }
            Some(observed) => {
                let observed = observed.is_ok();
                row.leader = Leader::Reaping;
                Next::Reap(handle.into(), anchor, observed)
            }
        }
    }

    fn observed(&self, handle: &str, result: io::Result<()>) -> Next<P::Anchor> {
        let mut ledger = self.ledger();
        let Some(row) = ledger.rows.get_mut(handle) else {
            return Next::Nothing;
        };
        if row.record.phase == Phase::Terminal {
            return Next::Nothing;
        }
        let lost = match &result {
            Err(e) if is_lost(e) => Some(io::Error::new(e.kind(), e.to_string())),
            Err(e) => {
                row.anomalies.push(format!("exit observation failed: {e}"));
                None
            }
            Ok(()) => None,
        };
        let observed = result.is_ok();
        row.notice = Some(result);
        match mem::replace(&mut row.leader, Leader::Released) {
            Leader::Held(anchor) => match lost {
                Some(lost) => {
                    drop(anchor);
                    row.lose(&lost);
                    Next::Nothing
                }
                // Claim the reap under the lock, also after an observer
                // failure, so no cancel can signal a group being released.
                None => {
                    row.leader = Leader::Reaping;
                    Next::Reap(handle.into(), anchor, observed)
                }
            },
            // The cleanup reaps (or fences) when it hands the leader back.
            other => {
                row.leader = other;
                Next::Nothing
            }
        }
    }

    fn run(self: &Arc<Self>, next: Next<P::Anchor>) {
        let Next::Reap(handle, anchor, observed) = next else {
            return;
        };
        if observed {
            let exit = self.platform.reap(anchor);
            self.reaped(&handle, exit);
            return;
        }
        let shared = Arc::clone(self);
        let reaping = handle.clone();
        let spawned = thread::Builder::new()
            .name("custody-reap".into())
            .spawn(move || {
                let _ = shared.contain(|| {
                    let exit = shared.platform.reap(anchor);
                    shared.reaped(&reaping, exit);
                });
            });
        if let Err(e) = spawned {
            self.reaped(&handle, Err(e));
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
            Err(e) if is_lost(&e) => row.lose(&e),
            Err(e) => {
                row.anomalies.push(format!("reap failed: {e}"));
                row.terminalize(ExitResult::unknown(), true);
            }
        }
    }

    /// Read once `cleaned` resolved; a missing outcome means the task died.
    fn cleanup_error(&self, handle: &str) -> Option<String> {
        let ledger = self.ledger();
        match &ledger.rows.get(handle)?.cancel.as_ref()?.outcome {
            Some(outcome) => outcome.error.clone(),
            None => Some("process-tree cleanup was abandoned".into()),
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
        let mut trees = Vec::new();
        let mut settles = Vec::new();
        for handle in live {
            let row = ledger.rows.get_mut(&handle).expect("listed above");
            if !matches!(row.leader, Leader::Reaping) {
                if row.cancel.is_none() {
                    self.start_cancel(&handle, row, SHUTDOWN_REASON);
                }
                let cancel = row.cancel.as_ref().expect("cancelled above");
                trees.push((handle.clone(), cancel.cleaned.clone().map(drop)));
            }
            settles.push((handle, row.done.wait()));
        }
        drop(ledger);
        let shared = Arc::clone(self);
        self.reply(async move {
            let mut failures = Vec::new();
            for (handle, cleaned) in trees {
                cleaned.await;
                if let Some(error) = shared.cleanup_error(&handle) {
                    failures.push(format!(
                        "custody handle {} process-tree cleanup failed: {error}",
                        go::quote(&handle)
                    ));
                }
            }
            let deadline = shared.clock.now() + SETTLE;
            for (handle, done) in settles {
                let remaining = deadline.saturating_duration_since(shared.clock.now());
                if !within(&*shared.clock, remaining, done).await {
                    failures.push(format!(
                        "custody handle {} did not terminalize before shutdown deadline",
                        go::quote(&handle)
                    ));
                    continue;
                }
                let anomalies = shared
                    .ledger()
                    .rows
                    .get(&handle)
                    .map(|row| row.anomalies.join("; "))
                    .unwrap_or_default();
                if !anomalies.is_empty() {
                    failures.push(format!(
                        "custody handle {} wait failed: {anomalies}",
                        go::quote(&handle)
                    ));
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

async fn within(clock: &dyn Clock, limit: Duration, event: impl Future<Output = ()>) -> bool {
    let timeout = clock.sleep(limit);
    select_biased! {
        () = event.fuse() => true,
        () = timeout.fuse() => false,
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
