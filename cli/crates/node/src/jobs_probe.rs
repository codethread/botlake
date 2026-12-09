//! Feature-only injection into the detached reclaim path. Fake anchors never
//! touch the kernel, so the probe can simulate loss of wait ownership safely.
use super::{Job, Platform, SpawnSpec, schedule_reclaim, to_napi};
use botlake_custody::platform::{Exit, ExitNotice};
use napi::Result;
use napi_derive::napi;
use std::io;
use std::os::fd::{BorrowedFd, RawFd};

enum JobFault {
    ExitCheck,
    Reap,
    Panic,
}

#[napi(catch_unwind)]
pub fn job_reclaim_probe() -> Result<()> {
    let spec = SpawnSpec {
        argv: Vec::new(),
        env: Default::default(),
        cwd: Default::default(),
        stdin: Vec::new(),
    };
    for fault in [&JobFault::ExitCheck, &JobFault::Reap, &JobFault::Panic] {
        let job = Job::start(fault, &spec, &[]).map_err(to_napi)?;
        schedule_reclaim(fault, job);
    }
    Ok(())
}

impl Platform for JobFault {
    type Anchor = i32;

    fn spawn(
        &self,
        _: &SpawnSpec,
        _: &[(BorrowedFd<'_>, RawFd)],
        notify: ExitNotice,
    ) -> io::Result<Self::Anchor> {
        notify(Err(io::Error::other("injected exit notice failure")));
        Ok(match self {
            Self::ExitCheck => 101,
            Self::Reap => 102,
            Self::Panic => 103,
        })
    }

    fn leader_pid(&self, child: &Self::Anchor) -> libc::pid_t {
        *child
    }

    fn signal(&self, _: &Self::Anchor, _: i32) -> io::Result<()> {
        match self {
            Self::ExitCheck => Err(io::Error::from_raw_os_error(libc::EPERM)),
            Self::Reap => Ok(()),
            Self::Panic => panic!("injected reclaim panic"),
        }
    }

    fn members(&self, _: &Self::Anchor) -> io::Result<usize> {
        unreachable!("owned jobs don't scan groups")
    }

    fn exited(&self, _: &Self::Anchor) -> io::Result<bool> {
        match self {
            Self::ExitCheck => Err(io::Error::from_raw_os_error(libc::ECHILD)),
            _ => Ok(true),
        }
    }

    fn reap(&self, _: Self::Anchor) -> io::Result<Exit> {
        Err(io::Error::from_raw_os_error(libc::ECHILD))
    }
}
