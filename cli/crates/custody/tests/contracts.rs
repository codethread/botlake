#![cfg(any(target_os = "macos", target_os = "linux"))]

use botlake_custody::job;
use botlake_custody::platform::{Anchor, Exit, ExitNotice, Native, Platform, SpawnSpec};
use futures_channel::oneshot;
use futures_executor::block_on;
use futures_timer::Delay;
use futures_util::future::{Either, select};
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{self, Read, Seek};
use std::mem;
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, OwnedFd, RawFd};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};

const TIMEOUT: Duration = Duration::from_secs(5);
const JOB_TIMEOUT: Duration = Duration::from_secs(10);
const ISOLATED_TIMEOUT: Duration = Duration::from_secs(30);
const READY: &[u8] = b"ready\n";

struct Fixture {
    _dir: tempfile::TempDir,
    root: PathBuf,
    child: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let child = root.join("custody-contract-child");
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/child.c");
        let status = Command::new("cc")
            .args(["-std=c11", "-Wall", "-Wextra", "-Werror"])
            .arg(source)
            .arg("-o")
            .arg(&child)
            .status()
            .expect("compile custody contract child with cc");
        assert!(status.success(), "fixture compiler: {status}");
        Self {
            _dir: dir,
            root,
            child,
        }
    }

    fn spec(&self, args: &[&str]) -> SpawnSpec {
        SpawnSpec {
            argv: std::iter::once(self.child.as_os_str().to_owned())
                .chain(args.iter().map(OsString::from))
                .collect(),
            env: Default::default(),
            cwd: self.root.clone(),
            stdin: Vec::new(),
        }
    }

    fn file(&self, name: &str) -> File {
        File::create(self.root.join(name)).unwrap()
    }

    fn read(&self, name: &str) -> Vec<u8> {
        fs::read(self.root.join(name)).unwrap()
    }

    fn ready(&self, child: &FixtureChild) {
        until(&format!("child {} readiness on fd 3", child.pid()), || {
            self.read("ready") == READY
        });
    }

    // The fixture stays alive until the test drops the writer, unless killed.
    fn controlled(
        &self,
        platform: &Native,
        spec: &SpawnSpec,
    ) -> (FixtureChild, Receiver<io::Result<()>>, io::PipeWriter) {
        let null = quiet();
        let ready = self.file("ready");
        let (control, hold) = io::pipe().unwrap();
        let start = Instant::now();
        let (anchor, rx) = spawn(
            platform,
            spec,
            &[
                (null.as_fd(), 1),
                (io::stderr().as_fd(), 2),
                (ready.as_fd(), 3),
                (control.as_fd(), 4),
            ],
        );
        assert!(start.elapsed() < TIMEOUT, "spawn waited for the child");
        self.ready(&anchor);
        (anchor, rx, hold)
    }
}

fn poll_until<T>(deadline: Instant, mut check: impl FnMut() -> Option<T>) -> Option<T> {
    loop {
        if let Some(value) = check() {
            return Some(value);
        }
        if Instant::now() >= deadline {
            return None;
        }
        thread::sleep(Duration::from_millis(10));
    }
}

fn until(what: &str, mut predicate: impl FnMut() -> bool) {
    poll_until(Instant::now() + TIMEOUT, || predicate().then_some(()))
        .unwrap_or_else(|| panic!("timed out waiting for {what}"));
}

// Tests retain the real anchor even if an assertion fails before fixture main
// installs its alarm. Cleanup waits for both OS exit and observer handoff; it
// never tries to reap a running child or bypass the native wait fence.
struct FixtureChild {
    native: Native,
    anchor: Option<Anchor>,
    handoff: Receiver<()>,
}

impl FixtureChild {
    fn spawn(
        native: &Native,
        spec: &SpawnSpec,
        fds: &[(BorrowedFd<'_>, RawFd)],
        notify: ExitNotice,
    ) -> io::Result<Self> {
        let (done, handoff) = mpsc::channel();
        let anchor = native.spawn(
            spec,
            fds,
            Box::new(move |result| {
                let _ = done.send(());
                notify(result);
            }),
        )?;
        Ok(Self {
            native: native.clone(),
            anchor: Some(anchor),
            handoff,
        })
    }

    fn anchor(&self) -> &Anchor {
        self.anchor.as_ref().unwrap()
    }

    fn pid(&self) -> libc::pid_t {
        self.anchor().pid()
    }

    fn reap(mut self) -> io::Result<Exit> {
        // Normal callers already received the exit notice. Never let an early
        // return from a broken wait block in Native::reap or hide the failure.
        self.reap_before(Instant::now())
    }

    fn reap_before(&mut self, deadline: Instant) -> io::Result<Exit> {
        match self
            .handoff
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        {
            // If the observer dropped the closure, it no longer uses the PID.
            Ok(()) | Err(mpsc::RecvTimeoutError::Disconnected) => (),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "fixture observer handoff",
                ));
            }
        }
        // An observer fault can report before the kill has taken effect.
        poll_until(deadline, || match self.native.exited(self.anchor()) {
            Ok(false) => None,
            result => Some(result),
        })
        .ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "fixture leader exit"))??;
        self.native.reap(self.anchor.take().unwrap())
    }

    fn cleanup(&mut self) -> io::Result<()> {
        // Keep the original group anchored until after signalling (even if
        // its leader is a zombie). The move fixture can have left that group;
        // never signal its new group, which belongs to the test runner.
        match self.native.signal(self.anchor(), libc::SIGKILL) {
            Ok(()) => (),
            Err(error) if error.raw_os_error() == Some(libc::ESRCH) => (),
            Err(error) => return Err(error),
        }
        if !self.native.exited(self.anchor())?
            && unsafe { libc::kill(self.pid(), libc::SIGKILL) } == -1
        {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(libc::ESRCH) {
                return Err(error);
            }
        }
        self.reap_before(Instant::now() + TIMEOUT)?;
        Ok(())
    }
}

impl Drop for FixtureChild {
    fn drop(&mut self) {
        if self.anchor.is_some() {
            let pid = self.pid();
            if let Err(error) = self.cleanup() {
                eprintln!("cleanup of custody fixture {pid} failed: {error}");
            }
        }
    }
}

fn spawn(
    platform: &Native,
    spec: &SpawnSpec,
    fds: &[(BorrowedFd<'_>, RawFd)],
) -> (FixtureChild, Receiver<io::Result<()>>) {
    let (tx, rx) = mpsc::channel();
    let child = FixtureChild::spawn(
        platform,
        spec,
        fds,
        Box::new(move |result| {
            let _ = tx.send(result);
        }),
    )
    .expect("spawn custody contract child");
    (child, rx)
}

fn waitable(pid: libc::pid_t) -> bool {
    // Query the OS independently of the adapter, without taking wait ownership.
    let mut info: libc::siginfo_t = unsafe { mem::zeroed() };
    let rc = unsafe {
        libc::waitid(
            libc::P_PID,
            pid as libc::id_t,
            &mut info,
            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
        )
    };
    assert_eq!(rc, 0, "waitid({pid}): {}", io::Error::last_os_error());
    let reported = unsafe { info.si_pid() };
    assert!(
        reported == pid || reported == 0,
        "unexpected wait PID {reported}"
    );
    reported == pid
}

fn observed(anchor: &FixtureChild, rx: Receiver<io::Result<()>>) {
    rx.recv_timeout(TIMEOUT)
        .unwrap_or_else(|error| panic!("waiting for fixture {} exit notice: {error}", anchor.pid()))
        .expect("observe child exit");
    assert!(
        waitable(anchor.pid()),
        "notification did not leave a waitable child"
    );
}

fn exit_is(exit: Exit, code: i32, signal: Option<&str>) {
    assert_eq!((exit.code, exit.signal.as_deref()), (code, signal));
}

fn quiet() -> File {
    File::options().write(true).open("/dev/null").unwrap()
}

fn wait_status(child: &mut Child, timeout: Duration) -> Option<ExitStatus> {
    poll_until(Instant::now() + timeout, || {
        child.try_wait().expect("check isolated test exit")
    })
}

fn isolated(name: &str, marker: &str, mut command: Command) {
    // A stuck fixture may still hold its parent's stderr open. Use files so
    // gathering the isolated harness's output does not wait for pipe EOF.
    let mut stdout = tempfile::tempfile().unwrap();
    let mut stderr = tempfile::tempfile().unwrap();
    let mut child = command
        .arg(std::env::current_exe().unwrap())
        .args(["--exact", name, "--nocapture"])
        .env(marker, "1")
        .stdout(stdout.try_clone().unwrap())
        .stderr(stderr.try_clone().unwrap())
        .spawn()
        .expect("run isolated contract test");
    let status = wait_status(&mut child, ISOLATED_TIMEOUT);
    if status.is_none() {
        child.kill().expect("kill timed-out isolated contract test");
        assert!(
            wait_status(&mut child, TIMEOUT).is_some(),
            "timed-out isolated test {name} (pid {}) did not exit after kill",
            child.id()
        );
    }
    let output = |file: &mut File| {
        let mut text = String::new();
        file.rewind().unwrap();
        file.read_to_string(&mut text).unwrap();
        text
    };
    let stdout = output(&mut stdout);
    assert!(
        status.is_some_and(|status| status.success()) && stdout.contains("1 passed"),
        "isolated test {name}: {}\nstdout:\n{stdout}\nstderr:\n{}",
        status.map_or_else(|| "timed out".to_owned(), |status| status.to_string()),
        output(&mut stderr)
    );
}

#[test]
fn child_reports_clean_descriptors_dispositions_and_mask() {
    const MARKER: &str = "BOTLAKE_CUSTODY_TEST_DIRTY_PARENT";
    if std::env::var_os(MARKER).is_none() {
        isolated(
            "child_reports_clean_descriptors_dispositions_and_mask",
            MARKER,
            Command::new("/usr/bin/env"),
        );
        return;
    }

    // Rust's test harness and the other contract tests must not see this state.
    unsafe {
        for sig in [libc::SIGHUP, libc::SIGPIPE, libc::SIGUSR2] {
            assert_ne!(libc::signal(sig, libc::SIG_IGN), libc::SIG_ERR);
        }
        let mut mask: libc::sigset_t = mem::zeroed();
        assert_eq!(libc::sigemptyset(&mut mask), 0);
        for sig in [libc::SIGTERM, libc::SIGUSR1, libc::SIGCHLD] {
            assert_eq!(libc::sigaddset(&mut mask, sig), 0);
        }
        assert_eq!(
            libc::pthread_sigmask(libc::SIG_BLOCK, &mask, std::ptr::null_mut()),
            0
        );
    }

    let fixture = Fixture::new();
    let platform = Native::new().unwrap();
    let mut spec = fixture.spec(&["report"]);
    spec.argv[0] = fixture.child.file_name().unwrap().to_owned();
    spec.env
        .insert("PATH".into(), fixture.root.as_os_str().to_owned());
    spec.env.insert(
        "CUSTODY_TEST_VALUE".into(),
        "explicit spawn environment".into(),
    );
    spec.stdin = (0..=255).cycle().take(256 * 1024).collect();

    let stdout = fixture.file("stdout");
    let stderr = fixture.file("stderr");
    let fd3 = fixture.file("fd3");
    let fd5 = fixture.file("fd5");
    // Deliberately NOT CLOEXEC. A child must not inherit it, even above the
    // largest mapped fd or if every normal Rust-opened fd is CLOEXEC.
    let leak = unsafe { libc::fcntl(fd5.as_raw_fd(), libc::F_DUPFD, 64) };
    assert!(
        leak >= 64,
        "duplicate inherited fd: {}",
        io::Error::last_os_error()
    );
    let leak = unsafe { OwnedFd::from_raw_fd(leak) };
    let (anchor, rx) = spawn(
        &platform,
        &spec,
        &[
            (stdout.as_fd(), 1),
            (stderr.as_fd(), 2),
            (fd3.as_fd(), 3),
            (fd5.as_fd(), 5),
        ],
    );
    drop(leak);
    let pid = anchor.pid();
    observed(&anchor, rx);
    assert_eq!(
        platform.members(anchor.anchor()).unwrap(),
        0,
        "exclude the zombie leader"
    );
    exit_is(anchor.reap().unwrap(), 0, None);
    assert_eq!(
        String::from_utf8(fixture.read("stdout")).unwrap(),
        format!(
            "cwd={}\nenv=explicit spawn environment\npgid={pid}\nsid={}\nfds=0,1,2,3,5,\nblocked=\nnondefault=\n",
            fixture.root.display(),
            unsafe { libc::getsid(0) }
        )
    );
    assert_eq!(fixture.read("stderr"), b"stderr\n");
    assert_eq!(fixture.read("fd5"), b"fd5\n");
    assert_eq!(fixture.read("fd3"), spec.stdin);

    // A bare name must not consult the host PATH or accept a PATH entry
    // relative to the parent cwd (Go's ErrDot), even before a valid entry.
    let mut path_spec = fixture.spec(&["exit", "0"]);
    path_spec.argv = ["sh", "-c", "exit 0"].into_iter().map(Into::into).collect();
    let null = quiet();
    let fds = [(null.as_fd(), 1), (null.as_fd(), 2)];
    let cwd = std::env::current_dir().unwrap();
    std::env::set_current_dir(&fixture.root).unwrap();
    let missing = FixtureChild::spawn(&platform, &path_spec, &fds, Box::new(|_| {}));
    path_spec = fixture.spec(&["exit", "0"]);
    path_spec.argv[0] = fixture.child.file_name().unwrap().to_owned();
    path_spec.env.insert(
        "PATH".into(),
        format!(".:{}", fixture.root.display()).into(),
    );
    let relative = FixtureChild::spawn(&platform, &path_spec, &fds, Box::new(|_| {}));
    std::env::set_current_dir(cwd).unwrap();
    // Go's `exec.ErrNotFound` text: callers relay it to users as Go did.
    assert!(matches!(
        missing,
        Err(e) if e.kind() == io::ErrorKind::NotFound
            && e.to_string() == "exec: \"sh\": executable file not found in $PATH"
    ));
    assert!(
        relative.is_err(),
        "accepted relative PATH hit before absolute entry"
    );
}

#[test]
fn immediate_children_notify_without_losing_exit_status() {
    let fixture = Fixture::new();
    let platform = Native::new().unwrap();
    let null = quiet();
    let fds = [(null.as_fd(), 1), (null.as_fd(), 2)];
    let children: Vec<_> = (128..144)
        .map(|code| {
            let (anchor, rx) = spawn(&platform, &fixture.spec(&["exit", &code.to_string()]), &fds);
            (anchor, rx, code)
        })
        .collect();
    for (anchor, rx, code) in children.into_iter().rev() {
        observed(&anchor, rx);
        let pid = anchor.pid();
        exit_is(anchor.reap().unwrap(), code, None);
        assert_eq!(
            unsafe { libc::waitpid(pid, std::ptr::null_mut(), libc::WNOHANG) },
            -1
        );
        assert_eq!(
            io::Error::last_os_error().raw_os_error(),
            Some(libc::ECHILD)
        );
    }
}

#[test]
fn exited_peeks_without_reaping() {
    let fixture = Fixture::new();
    let platform = Native::new().unwrap();
    // Without its readiness and control descriptors the fixture exits 90 by itself, and on
    // Linux that sometimes beat the signal below.
    let (anchor, rx, _hold) = fixture.controlled(&platform, &fixture.spec(&["hold"]));
    assert!(!platform.exited(anchor.anchor()).unwrap());
    platform.signal(anchor.anchor(), libc::SIGKILL).unwrap();
    observed(&anchor, rx);
    assert!(platform.exited(anchor.anchor()).unwrap());
    assert!(
        platform.exited(anchor.anchor()).unwrap(),
        "peeking left it waitable"
    );
    exit_is(anchor.reap().unwrap(), -1, Some("killed"));
}

#[test]
fn ignores_term_then_force_kills_without_waiting_for_stdin_reader() {
    let fixture = Fixture::new();
    let platform = Native::new().unwrap();
    let mut spec = fixture.spec(&["resist"]);
    spec.stdin = vec![0xa5; 2 * 1024 * 1024];
    let (anchor, rx, _hold) = fixture.controlled(&platform, &spec);
    assert_eq!(platform.members(anchor.anchor()).unwrap(), 1);
    platform.signal(anchor.anchor(), libc::SIGTERM).unwrap();
    assert!(
        !waitable(anchor.pid()),
        "SIGTERM unexpectedly terminated the child"
    );
    platform.signal(anchor.anchor(), libc::SIGKILL).unwrap();
    observed(&anchor, rx);
    exit_is(anchor.reap().unwrap(), -1, Some("killed"));
}

#[test]
fn group_scan_counts_descendant_zombie_while_leader_lives() {
    let fixture = Fixture::new();
    let platform = Native::new().unwrap();
    // The readiness marker is emitted after the leader's own waitid(WNOWAIT).
    let (anchor, rx, hold) = fixture.controlled(&platform, &fixture.spec(&["zombie"]));
    assert_eq!(platform.members(anchor.anchor()).unwrap(), 2);
    drop(hold);
    observed(&anchor, rx);
    assert_eq!(platform.members(anchor.anchor()).unwrap(), 0);
    exit_is(anchor.reap().unwrap(), 0, None);
}

#[test]
fn exited_leader_still_anchors_live_descendant() {
    let fixture = Fixture::new();
    let platform = Native::new().unwrap();
    let null = quiet();
    let ready = fixture.file("ready");
    let (anchor, rx) = spawn(
        &platform,
        &fixture.spec(&["orphan"]),
        &[(null.as_fd(), 1), (null.as_fd(), 2), (ready.as_fd(), 3)],
    );
    fixture.ready(&anchor);
    observed(&anchor, rx);
    assert_eq!(platform.members(anchor.anchor()).unwrap(), 1);
    platform.signal(anchor.anchor(), libc::SIGKILL).unwrap();
    // The orphan's new parent must reap it; run in a container with --init.
    until("the adopted descendant to be reaped", || {
        platform.members(anchor.anchor()).unwrap() == 0
    });
    assert!(waitable(anchor.pid()));
    exit_is(anchor.reap().unwrap(), 37, None);
}

#[test]
fn signal_preserves_permission_denied_on_own_group() {
    const MARKER: &str = "BOTLAKE_CUSTODY_TEST_RESTRICTED";
    if std::env::var_os(MARKER).is_none() {
        #[cfg(target_os = "macos")]
        let command = {
            let mut command = Command::new("/usr/bin/sandbox-exec");
            // Deny only the signal under test, so failure cleanup can SIGKILL.
            command.arg("-p").arg(format!(
                "(version 1) (allow default) (deny signal (signal-number {}))",
                libc::SIGTERM
            ));
            command
        };
        #[cfg(target_os = "linux")]
        let fixture = Fixture::new();
        #[cfg(target_os = "linux")]
        let command = {
            let mut command = Command::new(&fixture.child);
            command.arg("permission-run");
            command
        };
        isolated(
            "signal_preserves_permission_denied_on_own_group",
            MARKER,
            command,
        );
        return;
    }

    let fixture = Fixture::new();
    let platform = Native::new().unwrap();
    let (anchor, rx, hold) = fixture.controlled(&platform, &fixture.spec(&["hold"]));
    assert_eq!(unsafe { libc::getpgid(anchor.pid()) }, anchor.pid());
    let result = platform.signal(anchor.anchor(), libc::SIGTERM);
    drop(hold);
    observed(&anchor, rx);
    exit_is(anchor.reap().unwrap(), 0, None);
    assert_eq!(
        result
            .expect_err("sandbox must deny the signal")
            .raw_os_error(),
        Some(libc::EPERM)
    );
}

#[test]
fn signal_preserves_no_such_group_while_child_is_owned() {
    let fixture = Fixture::new();
    let platform = Native::new().unwrap();
    let parent_group = unsafe { libc::getpgrp() };
    let spec = fixture.spec(&["move", &parent_group.to_string()]);
    let (anchor, rx, hold) = fixture.controlled(&platform, &spec);
    // The leader is live and cannot be reused, but has left its original group.
    // Only the non-delivering signal 0 is used in this case.
    assert_eq!(unsafe { libc::getpgid(anchor.pid()) }, parent_group);
    let result = platform.signal(anchor.anchor(), 0);
    drop(hold);
    observed(&anchor, rx);
    exit_is(anchor.reap().unwrap(), 0, None);
    assert_eq!(
        result.expect_err("original group is gone").raw_os_error(),
        Some(libc::ESRCH)
    );
}

// Audit the order at the kill boundary without replacing any native operation.
struct CheckedKill {
    native: Native,
    killed: AtomicBool,
    exited_before_wait: Option<mpsc::Sender<()>>,
}

impl Platform for CheckedKill {
    type Anchor = FixtureChild;

    fn spawn(
        &self,
        spec: &SpawnSpec,
        fds: &[(BorrowedFd<'_>, RawFd)],
        notify: ExitNotice,
    ) -> io::Result<FixtureChild> {
        let exit = self.exited_before_wait.clone();
        FixtureChild::spawn(
            &self.native,
            spec,
            fds,
            Box::new(move |result| {
                notify(result);
                if let Some(exit) = exit {
                    let _ = exit.send(());
                }
            }),
        )
    }

    fn leader_pid(&self, anchor: &FixtureChild) -> libc::pid_t {
        self.native.leader_pid(anchor.anchor())
    }

    fn signal(&self, anchor: &FixtureChild, sig: i32) -> io::Result<()> {
        assert_eq!(sig, libc::SIGKILL);
        assert_eq!(
            waitable(anchor.pid()),
            self.exited_before_wait.is_some(),
            "unexpected leader state at group kill"
        );
        self.native.signal(anchor.anchor(), sig)?;
        assert!(
            !self.killed.swap(true, Ordering::SeqCst),
            "duplicate job kill"
        );
        Ok(())
    }

    fn members(&self, anchor: &FixtureChild) -> io::Result<usize> {
        self.native.members(anchor.anchor())
    }

    fn exited(&self, anchor: &FixtureChild) -> io::Result<bool> {
        self.native.exited(anchor.anchor())
    }

    fn reap(&self, anchor: FixtureChild) -> io::Result<Exit> {
        assert!(
            self.killed.load(Ordering::SeqCst),
            "job reaped before killing the group"
        );
        anchor.reap()
    }
}

// With a single reader, readiness or hangup guarantees this pipe read can
// proceed. Retry EINTR against the same time budget.
fn read_pipe(read: &mut io::PipeReader, buf: &mut [u8]) -> io::Result<usize> {
    let deadline = Instant::now() + TIMEOUT;
    let mut poll = libc::pollfd {
        fd: read.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if !remaining.is_zero() {
            match unsafe { libc::poll(&mut poll, 1, remaining.as_millis().max(1) as i32) } {
                1 => match read.read(buf) {
                    Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                    result => return result,
                },
                0 => continue,
                _ => {
                    let error = io::Error::last_os_error();
                    if error.kind() == io::ErrorKind::Interrupted {
                        continue;
                    }
                    return Err(error);
                }
            }
        }
        return Err(io::ErrorKind::TimedOut.into());
    }
}

fn job_descendant_ready(read: &mut io::PipeReader) {
    let mut marker = [0; READY.len()];
    let n = read_pipe(read, &mut marker).expect("wait for job descendant readiness on fd 3");
    // The C fixture publishes READY in one atomic pipe write.
    assert_eq!(&marker[..n], READY);
}

fn job_descendant_pipe_closed(read: &mut io::PipeReader) {
    // The descendant holds fd 3 until it dies. Check EOF while the leader
    // still anchors the group so a leader-only kill can be cleaned up.
    assert_eq!(
        read_pipe(read, &mut [0]).expect("wait for job descendant to close fd 3"),
        0
    );
}

fn wait_for_job(
    job: &mut job::Job<FixtureChild>,
    platform: &CheckedKill,
    deadline: Instant,
    cancel: impl std::future::Future<Output = ()>,
) {
    // Job::wait's stop deadline requests a kill, not a timeout for the exit
    // observer. A broken wait must not pin the scoped join or skip cleanup.
    let wait = std::pin::pin!(job.wait(platform, deadline, cancel));
    match block_on(select(wait, Delay::new(JOB_TIMEOUT))) {
        Either::Left((result, _)) => result.expect("wait for owned job"),
        Either::Right(_) => panic!("timed out waiting for owned job completion"),
    }
}

fn job_contract(cancel_after_ready: bool) {
    let fixture = Fixture::new();
    let platform = CheckedKill {
        native: Native::new().unwrap(),
        killed: AtomicBool::new(false),
        exited_before_wait: None,
    };
    let (cancel, cancelled) = oneshot::channel::<()>();
    let null = quiet();
    let (mut read, write) = io::pipe().unwrap();
    let spec = fixture.spec(&["job"]);
    let mut job = job::Job::start(
        &platform,
        &spec,
        &[
            (null.as_fd(), 1),
            (io::stderr().as_fd(), 2),
            (write.as_fd(), 3),
        ],
    )
    .unwrap();
    drop(write);
    let deadline = Instant::now() + Duration::from_secs(if cancel_after_ready { 30 } else { 2 });
    thread::scope(|scope| {
        let platform = &platform;
        let result = scope.spawn(move || {
            wait_for_job(&mut job, platform, deadline, async move {
                let _ = cancelled.await;
            });
            job
        });
        job_descendant_ready(&mut read);
        if cancel_after_ready {
            cancel.send(()).unwrap();
        }
        let job = result.join().unwrap();
        if cancel_after_ready {
            assert!(Instant::now() < deadline, "cancel waited for the deadline");
        } else {
            assert!(Instant::now() >= deadline, "killed before the deadline");
        }
        job_descendant_pipe_closed(&mut read);
        let result = job.finish(platform).unwrap();
        assert!(result.killed);
        exit_is(result.exit, -1, Some("killed"));
        assert!(platform.killed.load(Ordering::SeqCst));
    });
}

#[test]
fn owned_job_deadline_kills_group_before_reaping() {
    job_contract(false);
}

#[test]
fn owned_job_cancel_kills_group_before_reaping() {
    job_contract(true);
}

#[test]
fn owned_job_expired_deadline_wins_over_queued_exit() {
    let fixture = Fixture::new();
    let (observed, exit_ready) = mpsc::channel();
    let platform = CheckedKill {
        native: Native::new().unwrap(),
        killed: AtomicBool::new(false),
        exited_before_wait: Some(observed),
    };
    let null = quiet();
    let (mut read, write) = io::pipe().unwrap();
    let mut job = job::Job::start(
        &platform,
        &fixture.spec(&["orphan"]),
        &[
            (null.as_fd(), 1),
            (io::stderr().as_fd(), 2),
            (write.as_fd(), 3),
        ],
    )
    .unwrap();
    drop(write);
    job_descendant_ready(&mut read);
    exit_ready
        .recv_timeout(TIMEOUT)
        .expect("leader exit was queued before wait");

    let expired = Instant::now() - Duration::from_secs(1);
    wait_for_job(&mut job, &platform, expired, std::future::pending());
    job_descendant_pipe_closed(&mut read);
    let result = job.finish(&platform).unwrap();
    assert!(result.killed);
    exit_is(result.exit, 37, None);
}
