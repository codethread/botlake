#[cfg(not(panic = "unwind"))]
compile_error!("botlake-node requires panic=unwind to contain panics at the JavaScript boundary");

mod bridge;
mod bytes;
pub mod capture;
pub mod custody;
mod diagnostics;
pub mod jobs;

#[cfg(all(feature = "custody-probe", not(test)))]
mod custody_probe;
mod lock;

use napi::{Error, Result};
use napi_derive::napi;
use std::os::fd::IntoRawFd;

#[napi(object)]
pub struct Context {
    pub cwd: String,
    pub workspace: String,
    pub worktree: String,
    pub common: String,
}

#[napi(catch_unwind)]
pub fn resolve_context(
    cwd: String,
    workspace: String,
    worktree: String,
    common: String,
) -> Result<Context> {
    let ctx = botlake_context::resolve(&cwd, &workspace, &worktree, &common)
        .map_err(|e| Error::from_reason(format!("{e:#}")))?;
    Ok(Context {
        cwd: ctx.cwd,
        workspace: ctx.workspace,
        worktree: ctx.worktree,
        common: ctx.common,
    })
}

#[napi(catch_unwind)]
pub fn default_workspace(cwd: String, workspace: String) -> Result<String> {
    botlake_context::default_workspace(&cwd, &workspace)
        .map_err(|e| Error::from_reason(format!("{e:#}")))
}

#[napi(catch_unwind)]
pub fn timeout_ms(raw: String) -> Result<i64> {
    // The parser caps nanoseconds at i64::MAX; milliseconds fit exactly in a JS number.
    botlake_context::timeout_ms(&raw)
        .map(|ms| ms as i64)
        .map_err(|e| Error::from_reason(e.to_string()))
}

/// Transfers ownership of the locked descriptor. JS must close it to release the lock.
#[napi(catch_unwind)]
pub fn try_lock(path: String) -> Result<Option<i32>> {
    lock::try_exclusive(&path)
        .map(|file| file.map(IntoRawFd::into_raw_fd))
        .map_err(|e| Error::from_reason(format!("lock {path}: {e}")))
}

#[cfg(feature = "panic-probe")]
#[napi(catch_unwind)]
pub fn panic_probe() {
    panic!("botlake-node deliberate panic");
}
