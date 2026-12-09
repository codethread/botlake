//! Git worktree discovery. Reads `.git` and `commondir` directly; no Git process is needed.

use std::ffi::OsStr;
use std::fs;
use std::io::ErrorKind;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use anyhow::{Context as _, Result, anyhow, bail};

use crate::paths::clean;

/// Linked worktrees share the main checkout's lake, so the workspace is the
/// parent of the common `.git` directory.
pub(crate) fn workspace_from_common(common: &Path) -> Result<String> {
    common
        .parent()
        .filter(|_| common.file_name() == Some(OsStr::new(".git")))
        .map(|main| main.to_string_lossy().into_owned())
        .ok_or_else(|| anyhow!(
            "unsupported Git layout: common Git directory must be a repository .git directory, got {}; pass --workspace",
            common.display()
        ))
}

/// Returns the worktree root and the common Git directory for `cwd`.
pub(crate) fn git_context(
    cwd: &Path,
    canonical: fn(&Path) -> Result<PathBuf>,
) -> Result<(PathBuf, PathBuf)> {
    let mut root = canonical(cwd)?;
    let marker = loop {
        if root.file_name() == Some(OsStr::new(".git")) {
            bail!("cwd is inside Git metadata, not a worktree; pass --workspace");
        }
        let marker = root.join(".git");
        match fs::symlink_metadata(&marker) {
            Ok(_) => break marker,
            Err(err) if err.kind() == ErrorKind::NotFound => {
                if !root.pop() {
                    bail!("no Git worktree found; run git init or pass --workspace");
                }
            }
            Err(err) => return Err(err).with_context(|| format!("lstat {}", marker.display())),
        }
    };

    let info = fs::metadata(&marker).with_context(|| format!("stat {}", marker.display()))?;
    let gitdir = if info.is_dir() {
        marker
    } else if info.is_file() {
        let data = fs::read(&marker).with_context(|| format!("read {}", marker.display()))?;
        git_path(&marker, &data, b"gitdir: ")?
    } else {
        bail!(
            "invalid Git marker {}: expected directory or gitdir file",
            marker.display()
        );
    };
    let gitdir = canonical(&gitdir)?;
    let head = gitdir.join("HEAD");
    fs::metadata(&head).with_context(|| format!("stat {}", head.display()))?;

    let file = gitdir.join("commondir");
    let data = match fs::read(&file) {
        Ok(data) => data,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok((root, gitdir)),
        Err(err) => return Err(err).with_context(|| format!("read {}", file.display())),
    };
    let common = git_path(&file, &data, b"")?;
    if !fs::metadata(&common)
        .with_context(|| format!("stat {}", common.display()))?
        .is_dir()
    {
        bail!(
            "Git common directory is not a directory: {}",
            common.display()
        );
    }
    Ok((root, canonical(&common)?))
}

// Resolve relative paths from the metadata file, stripping only trailing CR/LF.
fn git_path(file: &Path, data: &[u8], prefix: &[u8]) -> Result<PathBuf> {
    let end = data
        .iter()
        .rposition(|&b| b != b'\r' && b != b'\n')
        .map_or(0, |i| i + 1);
    let path = data[..end]
        .strip_prefix(prefix)
        .filter(|path| !path.is_empty())
        .ok_or_else(|| anyhow!("invalid Git path in {}", file.display()))?;
    let path = Path::new(OsStr::from_bytes(path));
    Ok(if path.is_absolute() {
        path.to_path_buf()
    } else {
        clean(&file.with_file_name(path))
    })
}
