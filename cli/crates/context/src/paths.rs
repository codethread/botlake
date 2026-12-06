use std::env;
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};
use std::{ffi::OsStr, fs, os::unix::ffi::OsStrExt};

use anyhow::{Context as _, Result, bail};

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

/// Go admin uses filepath.Abs + EvalSymlinks, not realpath. On a case-insensitive
/// volume it preserves the caller's spelling of every component except symlinks.
pub(crate) fn admin_canonical(path: &Path) -> Result<PathBuf> {
    let absolute = caller_absolute(path)?;
    let mut dest = PathBuf::from("/");
    follow(&absolute, &mut dest, &mut 0)?;
    Ok(dest)
}

// A link target is interpreted relative to its parent. Walk its components before
// the original suffix: lexical cleaning of a link target containing `other-link/..`
// would produce the wrong directory. Return whether a suffix may follow.
fn follow(path: &Path, dest: &mut PathBuf, links: &mut usize) -> Result<bool> {
    if path.is_absolute() {
        *dest = PathBuf::from("/");
    }
    let mut dir = true;
    for component in path.as_os_str().as_bytes().split(|b| *b == b'/') {
        if !dir {
            bail!("not a directory: {}", dest.display());
        }
        match component {
            b"" | b"." => continue,
            b".." => {
                dest.pop();
            }
            name => {
                dest.push(OsStr::from_bytes(name));
                let meta = fs::symlink_metadata(&*dest)
                    .with_context(|| format!("lstat {}", dest.display()))?;
                dir = if meta.is_symlink() {
                    *links += 1;
                    if *links > 255 {
                        bail!("EvalSymlinks: too many links");
                    }
                    let target = fs::read_link(&*dest)
                        .with_context(|| format!("readlink {}", dest.display()))?;
                    dest.pop();
                    follow(&target, dest, links)?
                } else {
                    meta.is_dir()
                };
            }
        }
    }
    Ok(dir)
}
