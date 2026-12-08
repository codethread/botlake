//! Public custody records and read-only inspection projections.
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Starting,
    Running,
    Terminal,
}

/// How a cancelled tree stopped. `Forced` and `Uncertain` are process facts,
/// never evidence that the work finished on its own terms.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Stop {
    /// The whole tree was gone within the grace period after TERM.
    Graceful,
    /// KILL was needed and the tree was confirmed gone afterwards.
    Forced,
    /// Neither could be established: signalling failed, the group outlived
    /// KILL, or the leader's wait status was lost.
    Uncertain,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OutputRefs {
    pub stdout_ref: String,
    pub stderr_ref: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ExitResult {
    pub code: i32,
    pub signal: Option<String>,
}

impl ExitResult {
    /// Wire representation of a wait that produced no status.
    pub(crate) fn unknown() -> Self {
        Self {
            code: -1,
            signal: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CancellationResult {
    pub reason: String,
    pub stop: Stop,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observed_exit: Option<ExitResult>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LaunchFailure {
    pub message: String,
}

/// `handle` is the only addressable identity; the PID is deliberately absent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Record {
    pub handle: String,
    pub owner: String,
    pub key: String,
    pub phase: Phase,
    pub output: OutputRefs,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit: Option<ExitResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancellation: Option<CancellationResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub launch_failure: Option<LaunchFailure>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ActiveProcess {
    pub handle: String,
    pub owner: String,
    pub key: String,
}

/// A nonterminal record for supervisor diagnostics. The spawn-time IDs are
/// not proof of liveness or authority to signal a group.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveHandle {
    pub handle: String,
    pub owner: String,
    pub key: String,
    pub pid: Option<libc::pid_t>,
    pub pgid: Option<libc::pid_t>,
    pub stdout_path: String,
    pub stderr_path: String,
}
