use std::env;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};

use anyhow::{Context as _, Result};

// Preserve the caller's logical PWD only if it names the actual cwd.
pub(crate) fn current_dir() -> Result<PathBuf> {
    if let Some(pwd) = env::var_os("PWD")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
    {
        let dot = fs::metadata(".").context("stat current directory")?;
        if let Ok(found) = fs::metadata(&pwd)
            && (dot.dev(), dot.ino()) == (found.dev(), found.ino())
        {
            return Ok(pwd);
        }
    }
    env::current_dir().context("get current directory")
}

// Clean before resolving symlinks so `link/..` uses the lexical parent.
pub(crate) fn clean(path: &Path) -> PathBuf {
    let mut cleaned = PathBuf::new();
    for component in path.components() {
        if component == Component::ParentDir {
            cleaned.pop();
        } else {
            cleaned.push(component.as_os_str());
        }
    }
    cleaned
}

/// Absolute and lexically cleaned against the caller's directory; symlinks are kept.
pub fn caller_absolute(path: &Path) -> Result<PathBuf> {
    Ok(if path.is_absolute() {
        clean(path)
    } else {
        clean(&current_dir()?.join(path))
    })
}

pub(crate) fn canonical(path: &Path) -> Result<PathBuf> {
    let absolute = caller_absolute(path)?;
    fs::canonicalize(&absolute).with_context(|| format!("resolve {}", absolute.display()))
}
