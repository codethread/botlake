//! Process-group operations are valid only under exclusive wait ownership. No
//! process-wide wait-any or auto-reaping SIGCHLD disposition is compatible.
#[cfg(target_os = "linux")]
mod group_linux;
mod observer;
mod signals;
mod spawn;

pub use spawn::SpawnSpec;
use std::io;
use std::os::fd::{BorrowedFd, RawFd};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
    mpsc,
};

#[cfg(not(any(target_os = "macos", all(target_os = "linux", target_env = "gnu"))))]
compile_error!("custody requires Darwin or Linux with glibc >= 2.34 and pidfd support");

#[derive(Debug, PartialEq, Eq)]
pub struct Exit {
    pub code: i32,
    pub signal: Option<String>,
}

/// Enqueue a tagged message and return; never run ledger work on the observer.
/// Delivery (including registration failure) may race the return from spawn.
pub type ExitNotice = Box<dyn FnOnce(io::Result<()>) + Send>;

pub trait Platform {
    type Anchor;

    /// A failed shared observer cannot accept new work. Failures to observe an
    /// individual child do not fault its siblings.
    fn fault(&self) -> Option<String> {
        None
    }

    fn spawn(
        &self,
        spec: &SpawnSpec,
        fds: &[(BorrowedFd<'_>, RawFd)],
        notify: ExitNotice,
    ) -> io::Result<Self::Anchor>;
    /// Spawn-time PID and original process-group ID: every spawn leads its own group.
    fn leader_pid(&self, child: &Self::Anchor) -> libc::pid_t;
    fn signal(&self, child: &Self::Anchor, signal: i32) -> io::Result<()>;
    /// Exclude only the anchor itself if it is a zombie; descendant zombies count.
    fn members(&self, child: &Self::Anchor) -> io::Result<usize>;
    /// Without blocking or reaping: has the leader exited? For a child whose
    /// exit notice reported an observer failure.
    fn exited(&self, child: &Self::Anchor) -> io::Result<bool>;
    /// Consume the anchor. May block if the owner has not yet received exit.
    fn reap(&self, child: Self::Anchor) -> io::Result<Exit>;
}

/// Deliberately not Clone, Copy or constructible from a cached PID. Like
/// std::process::Child, this must be explicitly reaped; dropping isn't a kill.
#[must_use = "the wait owner must reap the child"]
#[derive(Debug)]
pub struct Anchor {
    pid: libc::pid_t,
    observed: mpsc::Receiver<()>,
    lost: Arc<AtomicBool>,
}

impl Anchor {
    pub fn pid(&self) -> libc::pid_t {
        self.pid
    }

    // Surfaces known wait theft before another operation. This check alone
    // cannot prove safety against an unrelated concurrent reaper; the Bun
    // ownership precondition is mandatory even on platforms with pidfds.
    // Returns the peeked PID: nonzero once the leader has exited, unreaped.
    fn check_wait_owner(&self) -> io::Result<libc::pid_t> {
        self.require_anchor()?;
        let exited = peek(libc::P_PID, self.pid as _).inspect_err(|e| {
            if e.raw_os_error() == Some(libc::ECHILD) {
                self.lost.store(true, Ordering::Release);
            }
        })?;
        self.require_anchor()?;
        Ok(exited)
    }

    fn require_anchor(&self) -> io::Result<()> {
        if self.lost.load(Ordering::Acquire) {
            return Err(io::Error::from_raw_os_error(libc::ECHILD));
        }
        Ok(())
    }
}

// WNOHANG may leave siginfo unchanged. Zero means not yet waitable.
fn peek(kind: libc::idtype_t, id: libc::id_t) -> io::Result<libc::pid_t> {
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    loop {
        let ret = unsafe {
            libc::waitid(
                kind,
                id,
                &mut info,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        };
        if ret == 0 {
            return Ok(unsafe { info.si_pid() });
        }
        let e = io::Error::last_os_error();
        if e.kind() != io::ErrorKind::Interrupted {
            return Err(e);
        }
    }
}

/// Clones share one kernel queue and observer thread.
#[derive(Clone)]
pub struct Native {
    observer: Arc<observer::Observer>,
}

impl Native {
    pub fn new() -> io::Result<Self> {
        Ok(Self {
            observer: Arc::new(observer::Observer::new()?),
        })
    }

    /// Panics contained when delivering exit notices, shared by all clones.
    pub fn exit_notice_panics(&self) -> (u32, Option<libc::pid_t>) {
        self.observer.recipient_panics()
    }
}

impl Platform for Native {
    type Anchor = Anchor;

    fn fault(&self) -> Option<String> {
        self.observer
            .failure()
            .map(|e| format!("custody exit observer failed: {e}"))
    }

    fn spawn(
        &self,
        spec: &SpawnSpec,
        fds: &[(BorrowedFd<'_>, RawFd)],
        notify: ExitNotice,
    ) -> io::Result<Anchor> {
        if let Some(error) = self.fault() {
            return Err(io::Error::other(error));
        }
        let pid = spawn::spawn(spec, fds)?;
        let (done, observed) = mpsc::channel();
        let lost = Arc::new(AtomicBool::new(false));
        let observed_loss = Arc::clone(&lost);
        let notify: ExitNotice = Box::new(move |result| {
            // Release early reapers only once registration/observation is over;
            // no later PID lookup by this watcher can alias a recycled PID.
            if let Err(e) = &result
                && e.raw_os_error() == Some(libc::ECHILD)
            {
                observed_loss.store(true, Ordering::Release);
            }
            let _ = done.send(());
            notify(result);
        });
        self.observer.register(pid, notify);
        Ok(Anchor {
            pid,
            observed,
            lost,
        })
    }

    fn leader_pid(&self, child: &Anchor) -> libc::pid_t {
        child.pid()
    }

    fn signal(&self, child: &Anchor, signal: i32) -> io::Result<()> {
        child.check_wait_owner()?;
        if unsafe { libc::kill(-child.pid, signal) } < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    fn members(&self, child: &Anchor) -> io::Result<usize> {
        child.check_wait_owner()?;
        #[cfg(target_os = "linux")]
        {
            group_linux::members(child.pid)
        }
        #[cfg(target_os = "macos")]
        {
            unsafe extern "C" {
                fn custody_group_members(pid: libc::pid_t, count: *mut usize) -> libc::c_int;
            }
            let mut count = 0;
            let errno = unsafe { custody_group_members(child.pid, &mut count) };
            if errno != 0 {
                return Err(io::Error::from_raw_os_error(errno));
            }
            Ok(count)
        }
    }

    fn exited(&self, child: &Anchor) -> io::Result<bool> {
        Ok(child.check_wait_owner()? != 0)
    }

    fn reap(&self, child: Anchor) -> io::Result<Exit> {
        // A disconnected watcher also no longer uses this PID. Most observer
        // faults still allow targeted cleanup. Known wait theft never does.
        let _ = child.observed.recv();
        child.require_anchor()?;
        let mut status = 0;
        loop {
            if unsafe { libc::waitpid(child.pid, &mut status, 0) } == -1 {
                let e = io::Error::last_os_error();
                if e.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(e);
            }
            if libc::WIFEXITED(status) {
                return Ok(Exit {
                    code: libc::WEXITSTATUS(status),
                    signal: None,
                });
            }
            if libc::WIFSIGNALED(status) {
                return Ok(Exit {
                    code: -1,
                    signal: Some(signals::name(libc::WTERMSIG(status))),
                });
            }
            // A traced child can stop even without WUNTRACED; retain ownership.
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn a_lost_anchor_never_targets_a_replacement_child() {
        let native = Native::new().unwrap();
        let mut replacement = Command::new("/bin/sh")
            .args(["-c", "exit 29"])
            .spawn()
            .unwrap();
        // Model numeric PID reuse deterministically; a fresh waitid(P_PID)
        // now succeeds but cannot restore the authority that was lost.
        let (tx, observed) = mpsc::channel();
        tx.send(()).unwrap();
        let stale = Anchor {
            pid: replacement.id() as _,
            observed,
            lost: Arc::new(AtomicBool::new(true)),
        };
        for error in [
            native.signal(&stale, 0).unwrap_err(),
            native.members(&stale).unwrap_err(),
            native.exited(&stale).unwrap_err(),
            native.reap(stale).unwrap_err(),
        ] {
            assert_eq!(error.raw_os_error(), Some(libc::ECHILD));
        }
        assert_eq!(replacement.wait().unwrap().code(), Some(29));
    }
}
