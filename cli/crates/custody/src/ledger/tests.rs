//! The ledger on a fake platform, a manual clock and an executor the test
//! drives, so every interleaving below is deterministic.
use super::*;
use futures_executor::LocalPool;
use futures_util::future::BoxFuture;
use futures_util::task::{FutureObj, SpawnError};
use serde_json::{Value, json};
use std::os::fd::{BorrowedFd, RawFd};
use std::os::unix::fs::PermissionsExt;
use std::sync::Condvar;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

#[derive(Debug, Clone, Copy, PartialEq)]
enum Life {
    Alive,
    Zombie(i32, Option<&'static str>),
    Reaped,
}

struct FakeChild {
    notify: Option<ExitNotice>,
    leader: Life,
    ignores_term: bool,
    /// Descendants that ignore TERM, and that survive even KILL.
    stubborn: usize,
    unkillable: usize,
    stolen: bool,
    reap_lost: bool,
    signal_error: Option<i32>,
}

#[derive(Default)]
struct World {
    children: Vec<FakeChild>,
    signals: Vec<(usize, i32)>,
    reaps: Vec<usize>,
    spawn_error: Option<i32>,
    panic_on_spawn: bool,
    panic_on_signal: bool,
    fault: Option<String>,
    after_reap: Option<Box<dyn FnOnce() + Send>>,
}

#[derive(Clone, Default)]
struct Fake(Arc<(Mutex<World>, Condvar)>);

struct Pid(usize);

impl Fake {
    fn world(&self) -> MutexGuard<'_, World> {
        self.0.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn child(&self, pid: usize, edit: impl FnOnce(&mut FakeChild)) {
        edit(&mut self.world().children[pid]);
    }

    fn notify(&self, pid: usize, result: io::Result<()>) {
        let notify = self.world().children[pid].notify.take();
        notify.expect("one notice per child")(result);
    }

    fn exit(&self, pid: usize, code: i32, signal: Option<&'static str>) {
        self.child(pid, |c| c.leader = Life::Zombie(code, signal));
        self.0.1.notify_all();
        if self.world().children[pid].notify.is_some() {
            self.notify(pid, Ok(()));
        }
    }

    /// Another reaper took the wait status; the observer reports ECHILD.
    fn steal(&self, pid: usize, notice: bool) {
        self.child(pid, |c| {
            c.stolen = true;
            c.leader = Life::Reaped;
        });
        if notice {
            self.notify(pid, Err(io::Error::from_raw_os_error(libc::ECHILD)));
        }
    }

    fn signals(&self) -> Vec<(usize, i32)> {
        self.world().signals.clone()
    }

    fn reaps(&self) -> Vec<usize> {
        self.world().reaps.clone()
    }
}

impl Platform for Fake {
    type Anchor = Pid;

    fn fault(&self) -> Option<String> {
        self.world().fault.clone()
    }

    fn spawn(
        &self,
        _: &SpawnSpec,
        _: &[(BorrowedFd<'_>, RawFd)],
        notify: ExitNotice,
    ) -> io::Result<Pid> {
        let mut world = self.world();
        assert!(!world.panic_on_spawn, "fake spawn panicked");
        if let Some(errno) = world.spawn_error {
            return Err(io::Error::from_raw_os_error(errno));
        }
        world.children.push(FakeChild {
            notify: Some(notify),
            leader: Life::Alive,
            ignores_term: false,
            stubborn: 0,
            unkillable: 0,
            stolen: false,
            reap_lost: false,
            signal_error: None,
        });
        Ok(Pid(world.children.len() - 1))
    }

    fn leader_pid(&self, child: &Pid) -> libc::pid_t {
        1000 + i32::try_from(child.0).unwrap()
    }

    fn signal(&self, child: &Pid, signal: i32) -> io::Result<()> {
        let mut world = self.world();
        assert!(!world.panic_on_signal, "fake signal panicked");
        let c = &mut world.children[child.0];
        if c.stolen {
            return Err(io::Error::from_raw_os_error(libc::ECHILD));
        }
        assert_ne!(c.leader, Life::Reaped, "signalled a released anchor");
        if let Some(errno) = c.signal_error {
            return Err(io::Error::from_raw_os_error(errno));
        }
        let exits = match signal {
            libc::SIGTERM if !c.ignores_term => Some("terminated"),
            libc::SIGKILL => {
                c.stubborn = 0;
                Some("killed")
            }
            _ => None,
        };
        world.signals.push((child.0, signal));
        drop(world);
        if let Some(name) = exits
            && self.world().children[child.0].leader == Life::Alive
        {
            self.exit(child.0, -1, Some(name));
        }
        Ok(())
    }

    fn members(&self, child: &Pid) -> io::Result<usize> {
        let world = self.world();
        let c = &world.children[child.0];
        if c.stolen {
            return Err(io::Error::from_raw_os_error(libc::ECHILD));
        }
        assert_ne!(c.leader, Life::Reaped, "scanned a released anchor");
        Ok(c.stubborn + c.unkillable + usize::from(c.leader == Life::Alive))
    }

    fn exited(&self, child: &Pid) -> io::Result<bool> {
        let world = self.world();
        let c = &world.children[child.0];
        if c.stolen {
            return Err(io::Error::from_raw_os_error(libc::ECHILD));
        }
        assert_ne!(c.leader, Life::Reaped, "peeked at a released anchor");
        Ok(c.leader != Life::Alive)
    }

    fn reap(&self, child: Pid) -> io::Result<Exit> {
        let (lock, exited) = &*self.0;
        let mut world = lock.lock().unwrap_or_else(PoisonError::into_inner);
        // Like waitpid: blocks until the leader exits.
        while world.children[child.0].leader == Life::Alive && !world.children[child.0].stolen {
            world = exited.wait(world).unwrap_or_else(PoisonError::into_inner);
        }
        world.reaps.push(child.0);
        let c = &mut world.children[child.0];
        let result = match mem::replace(&mut c.leader, Life::Reaped) {
            Life::Zombie(..) if c.reap_lost => Err(io::Error::from_raw_os_error(libc::ECHILD)),
            Life::Zombie(code, signal) => Ok(Exit {
                code,
                signal: signal.map(Into::into),
            }),
            _ => Err(io::Error::from_raw_os_error(libc::ECHILD)),
        };
        let after_reap = world.after_reap.take();
        drop(world);
        if let Some(after_reap) = after_reap {
            after_reap();
        }
        result
    }
}

type Sleepers = Vec<(Instant, oneshot::Sender<()>)>;

struct ManualClock(Mutex<(Instant, Sleepers)>);

impl Default for ManualClock {
    fn default() -> Self {
        Self(Mutex::new((Instant::now(), Vec::new())))
    }
}

impl ManualClock {
    fn state<T>(&self, f: impl FnOnce(&mut (Instant, Sleepers)) -> T) -> T {
        f(&mut self.0.lock().unwrap())
    }

    fn advance(&self, by: Duration) {
        self.state(|(now, sleepers)| {
            *now += by;
            let now = *now;
            for (_, tx) in sleepers.extract_if(.., |(at, _)| *at <= now) {
                let _ = tx.send(());
            }
        });
    }
}

impl Clock for ManualClock {
    fn now(&self) -> Instant {
        self.state(|(now, _)| *now)
    }

    fn sleep(&self, duration: Duration) -> BoxFuture<'static, ()> {
        let (tx, rx) = oneshot::channel();
        self.state(|(now, sleepers)| sleepers.push((*now + duration, tx)));
        self.advance(Duration::ZERO);
        Box::pin(rx.map(|_| ()))
    }
}

#[derive(Default)]
struct Queue(Mutex<Vec<FutureObj<'static, ()>>>, AtomicBool);

impl Spawn for Queue {
    fn spawn_obj(&self, task: FutureObj<'static, ()>) -> Result<(), SpawnError> {
        if self.1.load(Ordering::Relaxed) {
            return Err(SpawnError::shutdown());
        }
        self.0.lock().unwrap().push(task);
        Ok(())
    }
}

struct Harness {
    pool: LocalPool,
    queue: Arc<Queue>,
    clock: Arc<ManualClock>,
    fake: Fake,
    custody: Custody<Fake>,
    dir: tempfile::TempDir,
}

const OWNER: &str = "owner";

impl Harness {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let queue = Arc::new(Queue::default());
        let clock = Arc::new(ManualClock::default());
        let fake = Fake::default();
        let custody = Custody::new(
            dir.path().join("processes"),
            fake.clone(),
            clock.clone(),
            queue.clone(),
        )
        .unwrap();
        let mut harness = Self {
            pool: LocalPool::new(),
            queue,
            clock,
            fake,
            custody,
            dir,
        };
        harness.settle();
        harness
    }

    fn settle(&mut self) {
        loop {
            let tasks = mem::take(&mut *self.queue.0.lock().unwrap());
            if tasks.is_empty() {
                break;
            }
            for task in tasks {
                self.pool.spawner().spawn_obj(task).unwrap();
            }
            self.pool.run_until_stalled();
        }
        self.pool.run_until_stalled();
    }

    fn advance(&mut self, by: Duration) {
        self.clock.advance(by);
        self.settle();
    }

    fn call(&mut self, operation: &str, payload: Value) -> Reply {
        let env = Env::from([("PATH".into(), "/bin".into())]);
        let reply = self
            .custody
            .request(operation, payload.to_string().as_bytes(), &env);
        self.settle();
        reply
    }

    fn ready(&mut self, operation: &str, payload: Value) -> Result<Value, Error> {
        match self.call(operation, payload) {
            Reply::Ready(result) => result.map(|bytes| serde_json::from_slice(&bytes).unwrap()),
            Reply::Later(_) => panic!("{operation} should answer at once"),
        }
    }

    fn later(&mut self, operation: &str, payload: Value) -> Pending<Vec<u8>> {
        match self.call(operation, payload) {
            Reply::Later(pending) => pending,
            Reply::Ready(result) => panic!("{operation} answered at once: {result:?}"),
        }
    }

    fn spec(&self, argv: &str) -> Value {
        json!({ "argv": [argv], "cwd": self.dir.path() })
    }

    fn launch(&mut self, key: &str) -> String {
        let spec = self.spec("/bin/true");
        self.launch_spec(key, spec).unwrap()["handle"]
            .as_str()
            .unwrap()
            .into()
    }

    fn launch_spec(&mut self, key: &str, spec: Value) -> Result<Value, Error> {
        self.ready(
            "process.launch",
            json!({ "owner": OWNER, "key": key, "launch_spec": spec }),
        )
    }

    fn get(&mut self, handle: &str) -> Result<Value, Error> {
        self.ready("process.get", json!({ "handle": handle }))
    }

    fn cancel(&mut self, handle: &str) -> Reply {
        self.call(
            "process.cancel",
            json!({ "owner": OWNER, "handle": handle }),
        )
    }

    fn cancel_later(&mut self, handle: &str) -> Pending<Vec<u8>> {
        self.later(
            "process.cancel",
            json!({ "owner": OWNER, "handle": handle }),
        )
    }

    fn acknowledge(&mut self, owner: &str, handle: &str) -> Result<Value, Error> {
        self.ready(
            "process.acknowledge",
            json!({ "owner": owner, "handle": handle }),
        )
    }
}

fn resolved(pending: &mut Pending<Vec<u8>>) -> Option<Result<Value, Error>> {
    pending
        .now_or_never()
        .map(|result| result.map(|bytes| serde_json::from_slice(&bytes).unwrap()))
}

fn kind(result: Result<Value, Error>) -> ErrorKind {
    result.expect_err("should be rejected").kind
}

const TERM: i32 = libc::SIGTERM;
const KILL: i32 = libc::SIGKILL;

#[test]
fn launch_reserves_the_owner_and_key_pair() {
    let mut h = Harness::new();
    let spec = json!({ "argv": ["/bin/true"], "cwd": h.dir.path(), "env": { "A": "" } });
    let started = h.launch_spec("k", spec.clone()).unwrap();
    assert_eq!(started["phase"], "starting");
    let handle = started["handle"].as_str().unwrap();
    assert!(handle.len() == 40 && handle.starts_with("process-"));
    assert!(
        handle[8..]
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    );
    let dir = h.dir.path().join("processes").join(handle);
    for (field, name) in [("stdout_ref", "stdout.log"), ("stderr_ref", "stderr.log")] {
        assert_eq!(started["output"][field], dir.join(name).to_str().unwrap());
        let mode = fs::metadata(dir.join(name)).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    let running = h.get(handle).unwrap();
    assert_eq!(running["phase"], "running");
    assert_eq!(h.launch_spec("k", spec).unwrap(), running);

    // A missing variable is not an empty one; owner/key is the reservation.
    let other_env = json!({ "argv": ["/bin/true"], "cwd": h.dir.path(), "env": { "B": "" } });
    let conflict = h.launch_spec("k", other_env).unwrap_err();
    assert_eq!(conflict.kind, ErrorKind::Conflict);
    assert!(conflict.message.contains("different launch spec"));
    let other_owner = json!({ "owner": "other", "key": "k", "launch_spec": h.spec("/bin/true") });
    assert_ne!(
        h.ready("process.launch", other_owner).unwrap()["handle"],
        handle
    );

    let blank = json!({ "owner": " ", "key": "k", "launch_spec": h.spec("/bin/true") });
    assert_eq!(kind(h.ready("process.launch", blank)), ErrorKind::Request);
    let missing_cwd = json!({ "argv": ["/bin/true"], "cwd": "/no/such/dir" });
    let error = h.launch_spec("cwd", missing_cwd).unwrap_err();
    assert_eq!(
        error.message,
        format!(
            "launch spec cwd is unavailable: \"/no/such/dir\": {}",
            io::Error::from_raw_os_error(libc::ENOENT)
        )
    );
    assert_eq!(
        kind(h.launch_spec("bad", json!({ "argv": [] }))),
        ErrorKind::Request
    );
    assert_eq!(kind(h.ready("process.stop", json!({}))), ErrorKind::Request);

    h.fake.world().spawn_error = Some(libc::ENOENT);
    let failed = h.launch("missing");
    let failed = h.get(&failed).unwrap();
    assert_eq!(failed["phase"], "terminal");
    assert_eq!(
        failed["launch_failure"]["message"],
        io::Error::from_raw_os_error(libc::ENOENT).to_string()
    );
    let active = h.custody.active_processes();
    assert_eq!(active.len(), 2, "the launch failure is terminal");
    assert!(active.is_sorted_by(|a, b| a.handle < b.handle));
    assert!(active.contains(&ActiveProcess {
        handle: handle.into(),
        owner: OWNER.into(),
        key: "k".into()
    }));
    let owned = h
        .ready("process.list-owned", json!({ "owner": OWNER }))
        .unwrap();
    let handles: Vec<_> = owned
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["handle"].clone())
        .collect();
    assert_eq!(handles.len(), 2);
    assert!(handles.is_sorted_by_key(|h| h.as_str().unwrap().to_owned()));
}

#[test]
fn live_handles_report_only_nonterminal_rows_even_when_faulted() {
    let mut h = Harness::new();
    let a = h.launch("a");
    let b = h.launch("b");
    let exited = h.launch("exited");
    h.fake.exit(2, 0, None);
    h.settle();
    assert_eq!(h.get(&exited).unwrap()["phase"], "terminal");
    h.fake.world().spawn_error = Some(libc::ENOENT);
    h.launch("missing");
    h.fake.world().fault = Some("observer stopped".into());

    let live = h.custody.seal_and_list_live();
    assert_eq!(live.len(), 2);
    assert!(live.is_sorted_by(|a, b| a.handle < b.handle));
    for (handle, key, pid) in [(a, "a", 1000), (b, "b", 1001)] {
        let record = h.get(&handle).unwrap();
        assert!(live.contains(&LiveHandle {
            handle,
            owner: OWNER.into(),
            key: key.into(),
            pid: Some(pid),
            pgid: Some(pid),
            stdout_path: record["output"]["stdout_ref"].as_str().unwrap().into(),
            stderr_path: record["output"]["stderr_ref"].as_str().unwrap().into(),
        }));
    }
    assert!(h.fake.signals().is_empty());
}

#[test]
fn ordinary_exit_before_cancel_is_reported_without_signalling() {
    let mut h = Harness::new();
    let handle = h.launch("k");
    h.fake.exit(0, 3, None);
    h.settle();
    let terminal = h.get(&handle).unwrap();
    assert_eq!(terminal["exit"], json!({ "code": 3, "signal": null }));
    let Reply::Ready(Ok(cancelled)) = h.cancel(&handle) else {
        panic!("a terminal record answers cancel at once");
    };
    assert_eq!(
        serde_json::from_slice::<Value>(&cancelled).unwrap(),
        terminal
    );
    assert!(h.fake.signals().is_empty());
    assert_eq!(h.fake.reaps(), vec![0]);
}

#[test]
fn cancel_before_exit_keeps_the_unreaped_leader_until_the_group_is_gone() {
    let mut h = Harness::new();
    // The leader dies on TERM and the group is empty at the first scan: the
    // cleanup returns before the exit notice is processed.
    let graceful = h.launch("graceful");
    let mut pending = h.cancel_later(&graceful);
    let record = resolved(&mut pending).unwrap().unwrap();
    assert_eq!(
        record["cancellation"],
        json!({
            "reason": "cancelled by owner",
            "stop": "graceful",
            "observed_exit": { "code": -1, "signal": "terminated" }
        })
    );
    assert!(record.get("exit").is_none());

    // A descendant ignores TERM: the leader's exit notice arrives while the
    // cleanup still holds the anchor, and reaping waits for KILL and the scan.
    let tree = h.launch("tree");
    let live = h.custody.seal_and_list_live();
    let spec = h.spec("/bin/true");
    assert_eq!(kind(h.launch_spec("after-fence", spec)), ErrorKind::Closed);
    h.fake.child(1, |c| c.stubborn = 1);
    let mut pending = h.cancel_later(&tree);
    assert!(resolved(&mut pending).is_none());
    assert_eq!(
        h.fake.reaps(),
        vec![0],
        "leader 1 stays unreaped while its group lives"
    );
    assert_eq!(
        h.custody.seal_and_list_live(),
        live,
        "while the anchor is loaned"
    );
    h.advance(GRACE);
    let record = resolved(&mut pending).unwrap().unwrap();
    assert_eq!(record["cancellation"]["stop"], "forced");
    assert_eq!(
        record["cancellation"]["observed_exit"],
        json!({ "code": -1, "signal": "terminated" })
    );
    assert_eq!(h.fake.signals(), vec![(0, TERM), (1, TERM), (1, KILL)]);
    assert_eq!(h.fake.reaps(), vec![0, 1]);
}

#[test]
fn escalation_classifies_forced_and_uncertain_stops() {
    let mut h = Harness::new();
    let forced = h.launch("forced");
    h.fake.child(0, |c| c.ignores_term = true);
    let mut pending = h.cancel_later(&forced);
    h.advance(GRACE - POLL);
    assert!(resolved(&mut pending).is_none());
    assert_eq!(h.fake.signals(), vec![(0, TERM)]);
    h.advance(POLL);
    let record = resolved(&mut pending).unwrap().unwrap();
    assert_eq!(record["cancellation"]["stop"], "forced");
    assert_eq!(record["cancellation"]["observed_exit"]["signal"], "killed");

    // The group outlives KILL: the cancel fails, the stop is uncertain and the
    // leader's observed exit is still retained.
    let survivor = h.launch("survivor");
    h.fake.child(1, |c| {
        c.ignores_term = true;
        c.unkillable = 1;
    });
    let mut pending = h.cancel_later(&survivor);
    h.advance(GRACE);
    h.advance(GRACE);
    let error = resolved(&mut pending).unwrap().unwrap_err();
    assert!(error.message.contains("survived SIGKILL"), "{error}");
    let record = h.get(&survivor).unwrap();
    assert_eq!(record["cancellation"]["stop"], "uncertain");
    assert_eq!(record["cancellation"]["observed_exit"]["signal"], "killed");

    // Signalling fails: the leader keeps running and stays cancellable only
    // by its own exit, which then settles the record as uncertain.
    let denied = h.launch("denied");
    h.fake.child(2, |c| c.signal_error = Some(libc::EPERM));
    let mut pending = h.cancel_later(&denied);
    let error = resolved(&mut pending).unwrap().unwrap_err();
    assert!(error.message.ends_with(&format!(
        "signal process group with SIGTERM: {}",
        io::Error::from_raw_os_error(libc::EPERM)
    )));
    assert_eq!(h.get(&denied).unwrap()["phase"], "running");
    h.fake.exit(2, 0, None);
    h.settle();
    let record = h.get(&denied).unwrap();
    assert_eq!(record["cancellation"]["stop"], "uncertain");
    assert_eq!(
        record["cancellation"]["observed_exit"],
        json!({ "code": 0, "signal": null })
    );
    let Reply::Ready(repeat) = h.cancel(&denied) else {
        panic!("terminal")
    };
    assert_eq!(
        repeat.unwrap_err().kind,
        ErrorKind::Cleanup,
        "a repeated cancel reports the cleanup failure"
    );
}

#[test]
fn repeated_cancel_joins_one_cleanup() {
    let mut h = Harness::new();
    let handle = h.launch("k");
    h.fake.child(0, |c| c.ignores_term = true);
    let mut first = h.cancel_later(&handle);
    let mut second = h.cancel_later(&handle);
    h.advance(GRACE);
    let first = resolved(&mut first).unwrap().unwrap();
    assert_eq!(resolved(&mut second).unwrap().unwrap(), first);
    let Reply::Ready(Ok(third)) = h.cancel(&handle) else {
        panic!("terminal")
    };
    assert_eq!(serde_json::from_slice::<Value>(&third).unwrap(), first);
    assert_eq!(h.fake.signals(), vec![(0, TERM), (0, KILL)]);
}

#[test]
fn shutdown_joins_cancels_and_aggregates_failures() {
    let mut h = Harness::new();
    let owned = h.launch("owned");
    h.fake.child(0, |c| c.ignores_term = true);
    let live = h.launch("live");
    let denied = h.launch("denied");
    h.fake.child(2, |c| c.signal_error = Some(libc::EPERM));
    let finished = h.launch("finished");
    h.fake.exit(3, 0, None);
    let mut cancel = h.cancel_later(&owned);

    let mut shutdown = h.custody.shutdown();
    h.settle();
    assert_eq!(
        kind(h.launch_spec("late", h.spec("/bin/true"))),
        ErrorKind::Closed
    );
    h.advance(GRACE);
    assert!(resolved(&mut cancel).unwrap().is_ok());
    assert!(
        (&mut shutdown).now_or_never().is_none(),
        "waits for the denied leader"
    );
    h.advance(SETTLE);
    let error = shutdown.now_or_never().unwrap().unwrap_err();
    let lines: Vec<_> = error.message.lines().collect();
    let permission_denied = io::Error::from_raw_os_error(libc::EPERM);
    assert_eq!(
        lines,
        [
            format!(
                "custody handle {denied:?} process-tree cleanup failed: signal process group with SIGTERM: {permission_denied}"
            ),
            format!("custody handle {denied:?} did not terminalize before shutdown deadline"),
        ]
    );
    assert_eq!(
        h.get(&owned).unwrap()["cancellation"]["reason"],
        "cancelled by owner"
    );
    assert_eq!(
        h.get(&live).unwrap()["cancellation"]["reason"],
        "Botlake shutdown"
    );
    assert_eq!(h.get(&finished).unwrap()["exit"]["code"], 0);
    assert!(
        h.custody.shutdown().now_or_never().is_none(),
        "idempotent; still waits"
    );
}

#[test]
fn acknowledge_forgets_only_terminal_records_and_keeps_the_tombstone() {
    let mut h = Harness::new();
    let handle = h.launch("k");
    h.fake.child(0, |c| c.ignores_term = true);
    let mut pending = h.cancel_later(&handle);
    assert_eq!(kind(h.acknowledge(OWNER, &handle)), ErrorKind::NotTerminal);
    h.advance(GRACE);
    assert!(resolved(&mut pending).unwrap().is_ok());
    assert_eq!(
        kind(h.acknowledge("other", &handle)),
        ErrorKind::DifferentOwner
    );
    let dir = h.dir.path().join("processes").join(&handle);
    assert!(dir.is_dir());
    assert_eq!(
        h.acknowledge(OWNER, &handle).unwrap(),
        json!({ "acknowledged": true })
    );
    assert!(!dir.exists());
    assert_eq!(kind(h.get(&handle)), ErrorKind::UnknownHandle);
    assert_eq!(
        kind(h.acknowledge(OWNER, &handle)),
        ErrorKind::UnknownHandle
    );
    let Reply::Ready(cancel) = h.cancel(&handle) else {
        panic!("unknown")
    };
    assert_eq!(
        cancel.unwrap_err().message,
        format!("unknown custody handle {handle:?}")
    );
    let relaunch = h.launch_spec("k", h.spec("/bin/true")).unwrap_err();
    assert_eq!(relaunch.kind, ErrorKind::Acknowledged);
    assert!(relaunch.message.contains("already acknowledged"));
}

#[test]
fn a_lost_wait_status_fences_the_handle() {
    let mut h = Harness::new();
    // Stolen before any cancel: terminal at once, never signalled or reaped.
    let before = h.launch("before");
    h.fake.steal(0, true);
    h.settle();
    let record = h.get(&before).unwrap();
    assert_eq!(record["exit"], json!({ "code": -1, "signal": null }));
    assert!(matches!(h.cancel(&before), Reply::Ready(Ok(_))));

    // Stolen during the TERM grace: the next scan fails, nothing more is sent.
    let during = h.launch("during");
    h.fake.child(1, |c| c.ignores_term = true);
    let mut pending = h.cancel_later(&during);
    h.fake.steal(1, false);
    h.advance(POLL);
    assert!(resolved(&mut pending).unwrap().is_err());
    let record = h.get(&during).unwrap();
    assert_eq!(record["cancellation"]["stop"], "uncertain");
    assert_eq!(
        record["cancellation"]["observed_exit"],
        json!({ "code": -1, "signal": null })
    );

    // Stolen between an observed exit and the reap, after a graceful stop.
    let after = h.launch("after");
    h.fake.child(2, |c| {
        c.stubborn = 1;
        c.reap_lost = true;
    });
    let mut pending = h.cancel_later(&after);
    h.fake.child(2, |c| c.stubborn = 0);
    h.advance(POLL);
    let record = resolved(&mut pending).unwrap().unwrap();
    assert_eq!(record["cancellation"]["stop"], "uncertain");

    assert_eq!(h.fake.signals(), vec![(1, TERM), (2, TERM)]);
    assert_eq!(
        h.fake.reaps(),
        vec![2],
        "only the last reached waitpid, which failed"
    );
}

#[test]
fn an_observer_failure_keeps_the_child_cancellable_and_polls_for_its_exit() {
    let mut h = Harness::new();
    // Ordinary exit: no notice arrives, so the exit is found by polling and
    // reaped only then.
    let exits = h.launch("exits");
    h.fake.notify(0, Err(io::Error::other("kqueue failed")));
    h.settle();
    h.fake.child(0, |c| c.leader = Life::Zombie(7, None));
    assert_eq!(h.get(&exits).unwrap()["phase"], "running");
    h.advance(UNOBSERVED_POLL);
    assert_eq!(
        h.get(&exits).unwrap()["exit"],
        json!({ "code": 7, "signal": null })
    );

    // Cancel still signals: the leader stays held and unreaped until the
    // poll sees it exit after the group emptied.
    let cancelled = h.launch("cancelled");
    h.fake.notify(1, Err(io::Error::other("kqueue failed")));
    h.settle();
    let mut pending = h.cancel_later(&cancelled);
    assert!(
        resolved(&mut pending).is_none(),
        "waits for the unobserved exit"
    );
    h.advance(UNOBSERVED_POLL);
    let record = resolved(&mut pending).unwrap().unwrap();
    assert_eq!(record["cancellation"]["stop"], "graceful");
    assert_eq!(
        record["cancellation"]["observed_exit"]["signal"],
        "terminated"
    );
    assert_eq!(h.fake.signals(), vec![(1, TERM)]);
    assert_eq!(h.fake.reaps(), vec![0, 1]);

    // While the cleanup holds the anchor the poll leaves it alone; it peeks
    // again once KILL emptied the group and the leader came back.
    let forced = h.launch("forced");
    h.fake.child(2, |c| c.ignores_term = true);
    h.fake.notify(2, Err(io::Error::other("kqueue failed")));
    h.settle();
    let mut pending = h.cancel_later(&forced);
    h.advance(UNOBSERVED_POLL);
    assert_eq!(h.get(&forced).unwrap()["phase"], "running");
    h.advance(GRACE);
    assert!(resolved(&mut pending).is_none());
    h.advance(UNOBSERVED_POLL);
    let record = resolved(&mut pending).unwrap().unwrap();
    assert_eq!(record["cancellation"]["stop"], "forced");
    assert_eq!(h.fake.reaps(), vec![0, 1, 2]);
}

#[test]
fn cancel_after_unobserved_reap_claim_waits_without_signalling() {
    let mut h = Harness::new();
    let handle = h.launch("exit-during-cancel");
    h.fake.notify(0, Err(io::Error::other("observer failed")));
    h.settle();
    let shared = h.custody.shared.clone();
    let (send, receive) = std::sync::mpsc::channel();
    // Submit cancel after waitpid consumed the anchor, but before the ledger
    // receives the reap result. A mistaken signal here has no PID/PGID fence.
    h.fake.world().after_reap = Some(Box::new(move || {
        drop(shared.ledger.try_lock().expect("ledger held across reap"));
        send.send(shared.cancel(OWNER.into(), handle)).unwrap();
    }));
    h.fake.exit(0, 23, None);
    h.advance(UNOBSERVED_POLL);
    h.settle();
    let Reply::Later(mut pending) = receive.try_recv().unwrap() else {
        panic!("cancel must wait for the reap verdict");
    };
    let record = resolved(&mut pending).unwrap().unwrap();
    assert_eq!(record["exit"], json!({ "code": 23, "signal": null }));
    assert!(record.get("cancellation").is_none());
    assert!(h.fake.signals().is_empty());
    assert_eq!(h.fake.reaps(), vec![0]);
}

#[test]
fn an_interrupted_cleanup_hands_the_leader_back() {
    // The executor refuses the cleanup and the reply: the unreaped leader
    // returns to the ledger, so the next cancel escalates for real.
    let mut h = Harness::new();
    let retried = h.launch("retried");
    h.queue.1.store(true, Ordering::Relaxed);
    let mut pending = h.cancel_later(&retried);
    h.queue.1.store(false, Ordering::Relaxed);
    let error = resolved(&mut pending).unwrap().unwrap_err();
    assert_eq!(error.kind, ErrorKind::Faulted);
    let mut pending = h.cancel_later(&retried);
    let record = resolved(&mut pending).unwrap().unwrap();
    assert_eq!(record["cancellation"]["reason"], "cancelled by owner");
    assert_eq!(record["cancellation"]["stop"], "graceful");
    assert_eq!(h.fake.signals(), vec![(0, TERM)]);

    // Without a retry, the leader's own exit is still reaped.
    let mut h = Harness::new();
    let handle = h.launch("k");
    h.queue.1.store(true, Ordering::Relaxed);
    let mut pending = h.cancel_later(&handle);
    h.queue.1.store(false, Ordering::Relaxed);
    assert_eq!(
        resolved(&mut pending).unwrap().unwrap_err().kind,
        ErrorKind::Faulted
    );
    assert!(h.custody.fault().unwrap().contains("executor refused"));
    h.fake.exit(0, 0, None);
    h.settle();
    let record = h.get(&handle).unwrap();
    assert_eq!(record["cancellation"]["stop"], "uncertain");
    assert_eq!(record["cancellation"]["observed_exit"]["code"], 0);
    assert!(h.fake.signals().is_empty());
    assert_eq!(h.fake.reaps(), vec![0]);
    let Reply::Ready(repeat) = h.cancel(&handle) else {
        panic!("terminal")
    };
    assert!(repeat.unwrap_err().message.ends_with(ABANDONED));
}

#[test]
fn a_panic_faults_launches_but_leaves_existing_children_cancellable() {
    let mut h = Harness::new();
    let live = h.launch("live");
    h.fake.world().panic_on_spawn = true;
    let error = h.launch_spec("boom", h.spec("/bin/true")).unwrap_err();
    assert_eq!(error.kind, ErrorKind::Faulted);
    assert!(h.custody.fault().unwrap().contains("fake spawn panicked"));
    h.fake.world().panic_on_spawn = false;
    let refused = h.launch_spec("after", h.spec("/bin/true")).unwrap_err();
    assert_eq!(refused.kind, ErrorKind::Faulted);
    assert!(
        refused
            .message
            .starts_with("custody refuses launches: custody faulted by a panic")
    );
    assert_eq!(h.get(&live).unwrap()["phase"], "running");
    let mut pending = h.cancel_later(&live);
    assert_eq!(
        resolved(&mut pending).unwrap().unwrap()["cancellation"]["stop"],
        "graceful"
    );

    // A panic inside a task faults the instance too, and the reply says so.
    let mut h = Harness::new();
    let handle = h.launch("k");
    h.fake.world().panic_on_signal = true;
    let mut pending = h.cancel_later(&handle);
    let error = resolved(&mut pending).unwrap().unwrap_err();
    assert!(error.message.ends_with(ABANDONED), "{error}");
    assert!(h.custody.fault().unwrap().contains("fake signal panicked"));
    h.fake.world().panic_on_signal = false;
    h.fake.exit(0, 0, None);
    h.settle();
    assert_eq!(h.get(&handle).unwrap()["cancellation"]["stop"], "uncertain");
    assert_eq!(h.fake.reaps(), vec![0], "the returned leader was reaped");
}

#[test]
fn detached_handle_reaps_without_cancelling_or_pinning_an_idle_ledger() {
    let mut h = Harness::new();
    h.launch("ordinary");
    h.launch("poll");
    let weak = Arc::downgrade(&h.custody.shared);
    drop(h.custody);
    h.fake.notify(1, Err(io::Error::other("observer failed")));
    h.fake.exit(0, 0, None);
    h.pool.run_until_stalled();
    assert_eq!(h.fake.reaps(), vec![0]);
    h.fake.child(1, |c| c.leader = Life::Zombie(0, None));
    h.clock.advance(UNOBSERVED_POLL);
    h.pool.run_until_stalled();
    assert_eq!(h.fake.reaps(), vec![0, 1]);
    assert!(h.fake.signals().is_empty());
    assert!(weak.upgrade().is_none());
}

#[test]
fn shared_observer_fault_is_visible_and_refuses_new_launches() {
    let mut h = Harness::new();
    h.launch("before");
    let sibling = Custody::new(
        h.dir.path().join("sibling"),
        h.fake.clone(),
        h.clock.clone(),
        h.queue.clone(),
    )
    .unwrap();
    let spec = h.spec("/bin/true");
    let launch_sibling = |key| {
        let payload = json!({ "owner": OWNER, "key": key, "launch_spec": spec });
        let Reply::Ready(result) = sibling.request(
            "process.launch",
            payload.to_string().as_bytes(),
            &Env::new(),
        ) else {
            panic!("launch must reply at once");
        };
        result
    };
    launch_sibling("before").unwrap();
    let reason = "custody exit observer panicked";
    h.fake.world().fault = Some(reason.into());
    for custody in [&h.custody, &sibling] {
        assert_eq!(custody.fault().as_deref(), Some(reason));
    }
    assert_eq!(
        h.launch_spec("after", spec.clone()).unwrap_err().kind,
        ErrorKind::Faulted
    );
    assert_eq!(
        launch_sibling("after").unwrap_err().kind,
        ErrorKind::Faulted
    );
    for id in [0, 1] {
        h.fake.notify(id, Err(io::Error::other(reason)));
        h.fake.exit(id, 3, None);
    }
    h.settle();
    h.advance(UNOBSERVED_POLL);
    let mut reaps = h.fake.reaps();
    reaps.sort_unstable();
    assert_eq!(reaps, vec![0, 1]);
    assert!(h.fake.signals().is_empty());
}
