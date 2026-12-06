#![cfg(any(target_os = "macos", target_os = "linux"))]

use botlake_custody::job;
use botlake_custody::platform::{Anchor, Exit, ExitNotice, Native, Platform, SpawnSpec};
use futures_channel::oneshot;
use futures_executor::block_on;
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{self, Read};
use std::mem;
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, OwnedFd, RawFd};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};

const TIMEOUT: Duration = Duration::from_secs(5);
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

    fn ready(&self) {
        until("child readiness on fd 3", || self.read("ready") == READY);
    }

    // The fixture stays alive until the test drops the writer, unless killed.
    fn controlled(
        &self,
        platform: &Native,
        spec: &SpawnSpec,
    ) -> (Anchor, Receiver<io::Result<()>>, io::PipeWriter) {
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
        self.ready();
        (anchor, rx, hold)
    }
}

fn until(what: &str, mut predicate: impl FnMut() -> bool) {
    let deadline = Instant::now() + TIMEOUT;
    while !predicate() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        thread::sleep(Duration::from_millis(10));
    }
}

fn spawn(
    platform: &Native,
    spec: &SpawnSpec,
    fds: &[(BorrowedFd<'_>, RawFd)],
) -> (Anchor, Receiver<io::Result<()>>) {
    let (tx, rx) = mpsc::channel();
    let anchor = platform
        .spawn(
            spec,
            fds,
            Box::new(move |result| {
                let _ = tx.send(result);
            }),
        )
        .expect("spawn custody contract child");
    (anchor, rx)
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

fn observed(anchor: &Anchor, rx: Receiver<io::Result<()>>) {
    rx.recv_timeout(TIMEOUT)
        .expect("receive exit notification")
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

fn isolated(name: &str, marker: &str, mut command: Command) {
    let output = command
        .arg(std::env::current_exe().unwrap())
        .args(["--exact", name, "--nocapture"])
        .env(marker, "1")
        .output()
        .expect("run isolated contract test");
    assert!(
        output.status.success() && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
        "isolated test {name}: {}\nstdout:\n{}\nstderr:\n{}",
        output.status,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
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
        platform.members(&anchor).unwrap(),
        0,
        "exclude the zombie leader"
    );
    exit_is(platform.reap(anchor).unwrap(), 0, None);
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
    let missing = platform.spawn(&path_spec, &fds, Box::new(|_| {}));
    path_spec = fixture.spec(&["exit", "0"]);
    path_spec.argv[0] = fixture.child.file_name().unwrap().to_owned();
    path_spec.env.insert(
        "PATH".into(),
        format!(".:{}", fixture.root.display()).into(),
    );
    let relative = platform.spawn(&path_spec, &fds, Box::new(|_| {}));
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
        exit_is(platform.reap(anchor).unwrap(), code, None);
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
    assert!(!platform.exited(&anchor).unwrap());
    platform.signal(&anchor, libc::SIGKILL).unwrap();
    observed(&anchor, rx);
    assert!(platform.exited(&anchor).unwrap());
    assert!(
        platform.exited(&anchor).unwrap(),
        "peeking left it waitable"
    );
    exit_is(platform.reap(anchor).unwrap(), -1, Some("killed"));
}

#[test]
fn ignores_term_then_force_kills_without_waiting_for_stdin_reader() {
    let fixture = Fixture::new();
    let platform = Native::new().unwrap();
    let mut spec = fixture.spec(&["resist"]);
    spec.stdin = vec![0xa5; 2 * 1024 * 1024];
    let (anchor, rx, _hold) = fixture.controlled(&platform, &spec);
    assert_eq!(platform.members(&anchor).unwrap(), 1);
    platform.signal(&anchor, libc::SIGTERM).unwrap();
    assert!(
        !waitable(anchor.pid()),
        "SIGTERM unexpectedly terminated the child"
    );
    platform.signal(&anchor, libc::SIGKILL).unwrap();
    observed(&anchor, rx);
    exit_is(platform.reap(anchor).unwrap(), -1, Some("killed"));
}

#[test]
fn group_scan_counts_descendant_zombie_while_leader_lives() {
    let fixture = Fixture::new();
    let platform = Native::new().unwrap();
    // The readiness marker is emitted after the leader's own waitid(WNOWAIT).
    let (anchor, rx, hold) = fixture.controlled(&platform, &fixture.spec(&["zombie"]));
    assert_eq!(platform.members(&anchor).unwrap(), 2);
    drop(hold);
    observed(&anchor, rx);
    assert_eq!(platform.members(&anchor).unwrap(), 0);
    exit_is(platform.reap(anchor).unwrap(), 0, None);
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
    fixture.ready();
    observed(&anchor, rx);
    assert_eq!(platform.members(&anchor).unwrap(), 1);
    platform.signal(&anchor, libc::SIGKILL).unwrap();
    // The orphan's new parent must reap it; run in a container with --init.
    until("the adopted descendant to be reaped", || {
        platform.members(&anchor).unwrap() == 0
    });
    assert!(waitable(anchor.pid()));
    exit_is(platform.reap(anchor).unwrap(), 37, None);
}

#[test]
fn signal_preserves_permission_denied_on_own_group() {
    const MARKER: &str = "BOTLAKE_CUSTODY_TEST_RESTRICTED";
    let fixture = Fixture::new();
    if std::env::var_os(MARKER).is_none() {
        #[cfg(target_os = "macos")]
        let command = {
            let mut command = Command::new("/usr/bin/sandbox-exec");
            command.args(["-p", "(version 1) (allow default) (deny signal)"]);
            command
        };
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

    let platform = Native::new().unwrap();
    let (anchor, rx, hold) = fixture.controlled(&platform, &fixture.spec(&["hold"]));
    assert_eq!(unsafe { libc::getpgid(anchor.pid()) }, anchor.pid());
    let result = platform.signal(&anchor, libc::SIGTERM);
    drop(hold);
    observed(&anchor, rx);
    exit_is(platform.reap(anchor).unwrap(), 0, None);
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
    let result = platform.signal(&anchor, 0);
    drop(hold);
    observed(&anchor, rx);
    exit_is(platform.reap(anchor).unwrap(), 0, None);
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
    type Anchor = Anchor;

    fn spawn(
        &self,
        spec: &SpawnSpec,
        fds: &[(BorrowedFd<'_>, RawFd)],
        notify: ExitNotice,
    ) -> io::Result<Anchor> {
        let exit = self.exited_before_wait.clone();
        self.native.spawn(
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

    fn leader_pid(&self, anchor: &Anchor) -> libc::pid_t {
        self.native.leader_pid(anchor)
    }

    fn signal(&self, anchor: &Anchor, sig: i32) -> io::Result<()> {
        assert_eq!(sig, libc::SIGKILL);
        assert_eq!(
            waitable(anchor.pid()),
            self.exited_before_wait.is_some(),
            "unexpected leader state at group kill"
        );
        self.native.signal(anchor, sig)?;
        assert!(
            !self.killed.swap(true, Ordering::SeqCst),
            "duplicate job kill"
        );
        Ok(())
    }

    fn members(&self, anchor: &Anchor) -> io::Result<usize> {
        self.native.members(anchor)
    }

    fn exited(&self, anchor: &Anchor) -> io::Result<bool> {
        self.native.exited(anchor)
    }

    fn reap(&self, anchor: Anchor) -> io::Result<Exit> {
        assert!(
            self.killed.load(Ordering::SeqCst),
            "job reaped before killing the group"
        );
        self.native.reap(anchor)
    }
}

fn job_descendant_ready(read: &mut io::PipeReader) {
    let mut marker = [0; READY.len()];
    read.read_exact(&mut marker)
        .expect("job descendant reported readiness on fd 3");
    assert_eq!(marker, READY);
}

fn job_descendant_pipe_closed(read: &mut io::PipeReader) {
    // The descendant holds fd 3 until it dies. Bounded poll distinguishes
    // group kill from leader-only kill without using a PID after reap.
    let mut poll = libc::pollfd {
        fd: read.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    assert_eq!(
        unsafe { libc::poll(&mut poll, 1, TIMEOUT.as_millis() as i32) },
        1,
        "job descendant kept fd 3 open"
    );
    assert_eq!(read.read(&mut [0]).unwrap(), 0);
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
            block_on(job.wait(platform, deadline, async move {
                let _ = cancelled.await;
            }))
            .unwrap();
            job.finish(platform).unwrap()
        });
        job_descendant_ready(&mut read);
        if cancel_after_ready {
            cancel.send(()).unwrap();
        }
        let result = result.join().unwrap();
        if cancel_after_ready {
            assert!(Instant::now() < deadline, "cancel waited for the deadline");
        } else {
            assert!(Instant::now() >= deadline, "killed before the deadline");
        }
        assert!(result.killed);
        exit_is(result.exit, -1, Some("killed"));
        assert!(platform.killed.load(Ordering::SeqCst));
        job_descendant_pipe_closed(&mut read);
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
    block_on(job.wait(&platform, expired, std::future::pending())).unwrap();
    let result = job.finish(&platform).unwrap();
    assert!(result.killed);
    exit_is(result.exit, 37, None);
    job_descendant_pipe_closed(&mut read);
}
