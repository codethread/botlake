use std::env;
use std::ffi::OsStr;
use std::fs;
use std::io::ErrorKind;
use std::os::unix::{ffi::OsStrExt, fs::MetadataExt};
use std::path::{Component, Path, PathBuf};

use anyhow::{Context as _, Result, anyhow, bail};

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
        current_dir()?
    } else {
        canonical(Path::new(cwd))?
    };
    let mut context = Context {
        cwd: cwd.to_string_lossy().into_owned(),
        workspace: workspace.into(),
        worktree: worktree.into(),
        common: common.into(),
    };

    if workspace.is_empty() || worktree.is_empty() || common.is_empty() {
        let (root, git_common) = match git_context(&cwd) {
            Ok(found) => found,
            // Explicit workspaces do not depend on Git discovery succeeding.
            Err(_) if !workspace.is_empty() => return Ok(context),
            Err(err) => return Err(err),
        };
        if workspace.is_empty() {
            // Linked worktrees share the main checkout's lake.
            let main = git_common
                .parent()
                .filter(|_| git_common.file_name() == Some(OsStr::new(".git")))
                .ok_or_else(|| anyhow!(
                    "unsupported Git layout: common Git directory must be a repository .git directory, got {}; pass --workspace",
                    git_common.display()
                ))?;
            context.workspace = main.to_string_lossy().into_owned();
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

// Preserve the caller's logical PWD only if it names the actual cwd.
fn current_dir() -> Result<PathBuf> {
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
fn clean(path: &Path) -> PathBuf {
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

pub fn caller_absolute(path: &Path) -> Result<PathBuf> {
    Ok(if path.is_absolute() {
        clean(path)
    } else {
        clean(&current_dir()?.join(path))
    })
}

fn canonical(path: &Path) -> Result<PathBuf> {
    let absolute = caller_absolute(path)?;
    fs::canonicalize(&absolute).with_context(|| format!("resolve {}", absolute.display()))
}

fn git_context(cwd: &Path) -> Result<(PathBuf, PathBuf)> {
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

pub fn timeout_ms(raw: &str) -> Result<u64> {
    duration_ns(raw.strip_prefix('+').unwrap_or(raw))
        .filter(|&ns| (1_000_000..=i64::MAX as u64).contains(&ns))
        .map(|ns| ns / 1_000_000)
        .ok_or_else(|| anyhow!("invalid --timeout {raw:?}: expected a duration of at least 1ms"))
}

fn duration_ns(mut raw: &str) -> Option<u64> {
    let mut total = 0u64;
    while !raw.is_empty() {
        let (whole, rest) = split_digits(raw);
        let (fraction, rest) = rest
            .strip_prefix('.')
            .map(split_digits)
            .unwrap_or(("", rest));
        if whole.is_empty() && fraction.is_empty() {
            return None;
        }
        let unit_end = rest
            .find(|c: char| c == '.' || c.is_ascii_digit())
            .unwrap_or(rest.len());
        let unit = match &rest[..unit_end] {
            "ns" => 1,
            "us" | "µs" | "μs" => 1_000,
            "ms" => 1_000_000,
            "s" => 1_000_000_000,
            "m" => 60_000_000_000,
            "h" => 3_600_000_000_000,
            _ => return None,
        };
        let whole = if whole.is_empty() {
            0
        } else {
            whole.parse::<u64>().ok()?
        };
        let part = whole
            .checked_mul(unit)?
            .checked_add(fraction_ns(fraction, unit))?;
        total = total.checked_add(part)?;
        raw = &rest[unit_end..];
    }
    Some(total)
}

fn split_digits(raw: &str) -> (&str, &str) {
    raw.split_at(raw.len() - raw.trim_start_matches(|c: char| c.is_ascii_digit()).len())
}

// Go truncates each term to nanoseconds and uses float64 for the fractional
// conversion, accumulating digits only while they fit its precision limit.
fn fraction_ns(digits: &str, unit: u64) -> u64 {
    let mut fraction = 0u64;
    let mut scale = 1.0;
    for digit in digits.bytes() {
        if fraction > i64::MAX as u64 / 10 {
            break;
        }
        let next = 10 * fraction + u64::from(digit - b'0');
        if next > 1 << 63 {
            break;
        }
        fraction = next;
        scale *= 10.0;
    }
    (fraction as f64 * (unit as f64 / scale)) as u64
}
