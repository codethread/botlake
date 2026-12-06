//! Proof surface for `cli/crates/custody/proof`: spawn, notice and reap through the real native
//! platform from the main JS thread while the proof churns Bun and Node process machinery.
//! Compiled only with the `custody-probe` feature; production addons never expose it.

use botlake_custody::platform::{Anchor, Native, Platform, SpawnSpec};
use libc::{WEXITED, WNOHANG, WNOWAIT, c_int, id_t, siginfo_t};
use napi::{Error, Result};
use napi_derive::napi;
use std::{
    collections::BTreeMap,
    ffi::OsString,
    fs::File,
    io,
    os::fd::AsFd,
    path::PathBuf,
    sync::{
        Mutex, MutexGuard, OnceLock,
        mpsc::{self, Receiver, TryRecvError},
    },
};

static NATIVE: OnceLock<std::result::Result<Native, String>> = OnceLock::new();
/// Unreaped children by pid.
static HELD: Mutex<BTreeMap<i64, Held>> = Mutex::new(BTreeMap::new());

struct Held {
    anchor: Anchor,
    notice: Receiver<io::Result<()>>,
}

#[napi(object)]
pub struct ProbeExit {
    pub code: i32,
    pub signal: Option<String>,
}

fn native() -> Result<&'static Native> {
    NATIVE
        .get_or_init(|| Native::new().map_err(|e| e.to_string()))
        .as_ref()
        .map_err(|e| Error::from_reason(format!("Native::new: {e}")))
}

fn held() -> MutexGuard<'static, BTreeMap<i64, Held>> {
    HELD.lock().expect("custody proof state poisoned")
}

fn fail(context: &str, error: io::Error) -> Error {
    Error::from_reason(format!("{context}: {error}"))
}

/// Spawns argv with stdout and stderr on /dev/null and keeps the anchor until `custody_reap`.
/// The exit notice is held per child so JS can assert it arrives while the child is unreaped.
#[napi(catch_unwind)]
pub fn custody_spawn(argv: Vec<String>, cwd: String) -> Result<i64> {
    let null = File::options()
        .read(true)
        .write(true)
        .open("/dev/null")
        .map_err(|e| fail("open /dev/null", e))?;
    let spec = SpawnSpec {
        argv: argv.into_iter().map(OsString::from).collect(),
        env: BTreeMap::from([(OsString::from("PATH"), OsString::from("/usr/bin:/bin"))]),
        cwd: PathBuf::from(cwd),
        stdin: Vec::new(),
    };
    let (tx, notice) = mpsc::channel();
    let fd = null.as_fd();
    let anchor = native()?
        .spawn(
            &spec,
            &[(fd, 1), (fd, 2)],
            Box::new(move |r| {
                let _ = tx.send(r);
            }),
        )
        .map_err(|e| fail("spawn", e))?;
    let pid = i64::from(anchor.pid());
    held().insert(pid, Held { anchor, notice });
    Ok(pid)
}

/// Non-blocking read of the child's exit notice: true once an Ok notice was delivered (and
/// consumed), false while pending. A failed notice or a dropped notifier throws with its text.
#[napi(catch_unwind)]
pub fn custody_notice(pid: i64) -> Result<bool> {
    let held = held();
    let entry = held
        .get(&pid)
        .ok_or_else(|| Error::from_reason(format!("no unreaped custody child {pid}")))?;
    match entry.notice.try_recv() {
        Ok(Ok(())) => Ok(true),
        Ok(Err(e)) => Err(fail(&format!("exit notice for {pid}"), e)),
        Err(TryRecvError::Empty) => Ok(false),
        Err(TryRecvError::Disconnected) => Err(Error::from_reason(format!(
            "platform dropped the exit notifier for {pid} without a notice"
        ))),
    }
}

/// Whether the child has exited and is still waitable, checked without consuming its status.
/// ECHILD is an error: custody's children must stay direct, waitable children of this process.
#[napi(catch_unwind)]
pub fn custody_exited(pid: i64) -> Result<bool> {
    // SAFETY: siginfo_t is plain data and waitid only writes through the valid pointer.
    let mut info: siginfo_t = unsafe { std::mem::zeroed() };
    let rc: c_int = unsafe {
        libc::waitid(
            libc::P_PID,
            pid as id_t,
            &mut info,
            WEXITED | WNOHANG | WNOWAIT,
        )
    };
    if rc != 0 {
        return Err(fail(&format!("waitid {pid}"), io::Error::last_os_error()));
    }
    #[cfg(target_os = "linux")]
    // SAFETY: waitid succeeded, so the union member si_pid reads is initialised.
    let ready = unsafe { info.si_pid() } != 0;
    #[cfg(not(target_os = "linux"))]
    let ready = info.si_pid != 0;
    Ok(ready)
}

/// Reaps one spawned child through the platform, from whichever thread calls it.
#[napi(catch_unwind)]
pub fn custody_reap(pid: i64) -> Result<ProbeExit> {
    let Held { anchor, .. } = held()
        .remove(&pid)
        .ok_or_else(|| Error::from_reason(format!("no unreaped custody child {pid}")))?;
    let exit = native()?.reap(anchor).map_err(|e| fail("reap", e))?;
    Ok(ProbeExit {
        code: exit.code,
        signal: exit.signal,
    })
}
