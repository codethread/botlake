//! Reservation-free eval/install jobs. A future waits on a single shared timer
//! service, an explicit cancel and the native exit notice; no sleeping thread
//! or bounded executor slot is needed for a quiet job.
use crate::platform::{Exit, Platform, SpawnSpec};
use futures_channel::oneshot;
use futures_timer::Delay;
use futures_util::future::{Fuse, FusedFuture};
use futures_util::{FutureExt, select_biased};
use std::future::Future;
use std::io;
use std::os::fd::{BorrowedFd, RawFd};
use std::time::Instant;

#[derive(Debug)]
pub struct JobExit {
    pub exit: Exit,
    pub killed: bool,
}

#[must_use = "a started owned job must be finished"]
pub struct Job<A> {
    child: A,
    observed: Fuse<oneshot::Receiver<io::Result<()>>>,
    killed: bool,
}

impl<A> Job<A> {
    pub fn start(
        platform: &impl Platform<Anchor = A>,
        spec: &SpawnSpec,
        fds: &[(BorrowedFd<'_>, RawFd)],
    ) -> io::Result<Self> {
        let (tx, observed) = oneshot::channel();
        let observed = observed.fuse();
        let child = platform.spawn(
            spec,
            fds,
            Box::new(move |r| {
                let _ = tx.send(r);
            }),
        )?;
        Ok(Self {
            child,
            observed,
            killed: false,
        })
    }

    pub fn leader_pid(&self, platform: &impl Platform<Anchor = A>) -> libc::pid_t {
        platform.leader_pid(&self.child)
    }

    /// Stop and ordinary exit race under one owner. An already-ready stop
    /// takes precedence: even a zombie leader still anchors a live subtree.
    /// An error (or dropping the waiting future) never consumes the anchor.
    pub async fn wait(
        &mut self,
        platform: &impl Platform<Anchor = A>,
        deadline: Instant,
        cancel: impl Future<Output = ()>,
    ) -> io::Result<()> {
        if let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
            let timeout = Delay::new(remaining);
            select_biased! {
                _ = cancel.fuse() => (),
                _ = timeout.fuse() => (),
                result = &mut self.observed => {
                    notice(result)?;
                    // The timer worker may not yet have delivered its wakeup.
                    if Instant::now() >= deadline { self.kill(platform)?; }
                    return Ok(());
                }
            }
        }
        self.kill(platform)?;
        notice((&mut self.observed).await)
    }

    /// Never interpret permission denial or a missing group as a successful kill.
    pub fn kill(&mut self, platform: &impl Platform<Anchor = A>) -> io::Result<()> {
        if !self.killed {
            platform.signal(&self.child, libc::SIGKILL)?;
            self.killed = true;
        }
        Ok(())
    }

    /// For recovery after a failed wait: resolves once this child's exit notice
    /// has been delivered or abandoned, whatever it said. Until then a leader
    /// that `exited` reports gone may still make `finish` wait for the notice.
    pub async fn observed(&mut self) {
        if !self.observed.is_terminated() {
            let _ = (&mut self.observed).await;
        }
    }

    /// Without blocking or reaping: has the leader exited? For recovery after a
    /// failed wait, when no exit notice will arrive.
    pub fn exited(&self, platform: &impl Platform<Anchor = A>) -> io::Result<bool> {
        platform.exited(&self.child)
    }

    /// After successful wait, release the anchor and collect the leader status.
    /// May also be used after a failed wait, but can then block until real exit.
    pub fn finish(self, platform: &impl Platform<Anchor = A>) -> io::Result<JobExit> {
        Ok(JobExit {
            exit: platform.reap(self.child)?,
            killed: self.killed,
        })
    }
}

fn notice(result: Result<io::Result<()>, oneshot::Canceled>) -> io::Result<()> {
    result.map_err(|_| io::Error::other("owned job observer disconnected"))?
}
