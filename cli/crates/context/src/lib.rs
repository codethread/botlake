//! Git and workspace discovery shared by `bl` and the supervisor's native addon.
//!
//! Callers pass flag values and environment defaults as plain strings; an empty
//! string means "not supplied". Nothing here reads `BL_WORKSPACE`.

mod git;
mod paths;
mod timeout;

use std::path::{Path, PathBuf};

use anyhow::Result;

pub use paths::caller_absolute;
pub use timeout::timeout_ms;

#[derive(Debug)]
pub struct Context {
    pub cwd: String,
    pub workspace: String,
    pub worktree: String,
    pub common: String,
}

/// `workspace` is the parsed flag value, with BL_WORKSPACE supplied by the caller as its default.
pub fn resolve(cwd: &str, workspace: &str, worktree: &str, common: &str) -> Result<Context> {
    let cwd = if cwd.is_empty() {
        paths::current_dir()?
    } else {
        paths::canonical(Path::new(cwd))?
    };
    let mut context = Context {
        cwd: cwd.to_string_lossy().into_owned(),
        workspace: workspace.into(),
        worktree: worktree.into(),
        common: common.into(),
    };

    if workspace.is_empty() || worktree.is_empty() || common.is_empty() {
        let (root, git_common) = match git::git_context(&cwd, paths::canonical) {
            Ok(found) => found,
            // Explicit workspaces do not depend on Git discovery succeeding.
            Err(_) if !workspace.is_empty() => return Ok(context),
            Err(err) => return Err(err),
        };
        if workspace.is_empty() {
            context.workspace = git::workspace_from_common(&git_common)?;
        }
        if worktree.is_empty() {
            context.worktree = root.to_string_lossy().into_owned();
        }
        if common.is_empty() {
            context.common = git_common.to_string_lossy().into_owned();
        }
    }
    Ok(context)
}

/// The workspace for admin commands. `workspace` is the caller-supplied
/// `BL_WORKSPACE` (or flag) value and wins without touching the filesystem;
/// otherwise the workspace is discovered from `cwd` (empty means the process's
/// logical working directory).
pub fn default_workspace(cwd: &str, workspace: &str) -> Result<String> {
    if !workspace.is_empty() {
        return Ok(workspace.into());
    }
    let cwd = if cwd.is_empty() {
        paths::current_dir()?
    } else {
        PathBuf::from(cwd)
    };
    let (_, common) = git::git_context(&cwd, paths::admin_canonical)?;
    git::workspace_from_common(&common)
}
