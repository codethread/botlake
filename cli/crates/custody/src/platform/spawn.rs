use std::collections::BTreeMap;
use std::env;
use std::ffi::{CStr, CString, OsStr, OsString};
use std::fs::{self, File, OpenOptions, Permissions};
use std::io::{self, Write};
use std::mem::MaybeUninit;
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::PathBuf;
use std::ptr;

pub struct SpawnSpec {
    pub argv: Vec<OsString>,
    pub env: BTreeMap<OsString, OsString>,
    pub cwd: PathBuf,
    pub stdin: Vec<u8>,
}

/// Spawn a process group leader in the current session. Mappings must provide
/// stdout and stderr; stdin is supplied by the spec. All other fds are closed
/// unless explicitly mapped. On Linux this requires glibc 2.34 or newer.
pub fn spawn(spec: &SpawnSpec, fds: &[(BorrowedFd<'_>, RawFd)]) -> io::Result<libc::pid_t> {
    if !spec.cwd.is_absolute() {
        return Err(invalid("spawn requires an absolute cwd"));
    }
    let cwd = CString::new(spec.cwd.as_os_str().as_bytes()).map_err(io::Error::from)?;
    let argv = spec
        .argv
        .iter()
        .map(|arg| CString::new(arg.as_bytes()))
        .collect::<Result<Vec<_>, _>>()?;
    let env = spec
        .env
        .iter()
        .map(|(key, value)| {
            let key = key.as_bytes();
            if key.is_empty() || key.contains(&b'=') {
                return Err(invalid("invalid spawn environment key"));
            }
            Ok(CString::new([key, b"=", value.as_bytes()].concat())?)
        })
        .collect::<io::Result<Vec<_>>>()?;
    let command = spec
        .argv
        .first()
        .ok_or_else(|| invalid("empty spawn argv"))?;
    let program = resolve(
        command,
        spec.env.get(OsStr::new("PATH")).map(OsString::as_os_str),
        effective_execute_access,
    )?;

    let mut mappings = BTreeMap::new();
    for &(source, target) in fds {
        if target < 1 || mappings.insert(target, source).is_some() {
            return Err(invalid("spawn target fds must be positive and unique"));
        }
    }
    if !mappings.contains_key(&1) || !mappings.contains_key(&2) {
        return Err(invalid(
            "spawn requires explicit stdout and stderr mappings",
        ));
    }
    let stdin = prepare_stdin(&spec.stdin)?;
    mappings.insert(0, stdin.as_fd());

    let mut actions = FileActions::new()?;
    // Darwin 10.15+ and glibc expose the child-only chdir as an extension.
    posix(unsafe { libc::posix_spawn_file_actions_addchdir_np(&mut actions.0, cwd.as_ptr()) })?;
    // First pack every source into consecutive child slots. A source in this
    // range needs a CLOEXEC parent duplicate so earlier dup2s cannot clobber
    // it. Working in a dense range keeps the action list O(mapped fds), even
    // when the final mapping is sparse or cyclic.
    let slots = RawFd::try_from(mappings.len()).map_err(|_| invalid("too many mapped fds"))?;
    let mut staged = Vec::new();
    for (slot, source) in (0..slots).zip(mappings.values()) {
        let mut fd = source.as_raw_fd();
        if fd < slots {
            fd = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, slots) };
            if fd == -1 {
                return Err(io::Error::last_os_error());
            }
            staged.push(unsafe { OwnedFd::from_raw_fd(fd) });
        }
        posix(unsafe { libc::posix_spawn_file_actions_adddup2(&mut actions.0, fd, slot) })?;
    }
    #[cfg(target_os = "linux")]
    posix(unsafe { libc::posix_spawn_file_actions_addclosefrom_np(&mut actions.0, slots) })?;
    // Sorted targets are >= their slot index. Move the highest first so no
    // remaining source slot is overwritten; leave no temporary slot open.
    for (slot, &target) in (0..slots).zip(mappings.keys()).rev() {
        if target != slot {
            posix(unsafe { libc::posix_spawn_file_actions_adddup2(&mut actions.0, slot, target) })?;
            posix(unsafe { libc::posix_spawn_file_actions_addclose(&mut actions.0, slot) })?;
        }
    }

    let attrs = Attributes::new()?;
    let argv = c_pointers(&argv);
    let env = c_pointers(&env);
    let mut pid = 0;
    posix(unsafe {
        libc::posix_spawn(
            &mut pid,
            program.as_ptr(),
            &actions.0,
            &attrs.0,
            argv.as_ptr(),
            env.as_ptr(),
        )
    })
    .map_err(|e| io::Error::new(e.kind(), format!("posix_spawn {program:?}: {e}")))?;
    Ok(pid)
}

fn prepare_stdin(input: &[u8]) -> io::Result<File> {
    if input.is_empty() {
        return File::open("/dev/null");
    }
    // Staged stdin is seekable. The child sees a read-only fd at
    // offset zero and EOF after the bytes, without holding a feeder thread or
    // requiring the child to consume input before spawn returns.
    let dir = tempfile::Builder::new()
        .permissions(Permissions::from_mode(0o700))
        .tempdir()?;
    let path = dir.path().join("stdin");
    let mut writer = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)?;
    let reader = File::open(&path)?;
    fs::remove_file(path)?;
    dir.close()?;
    writer.write_all(input)?;
    Ok(reader)
}

fn resolve(
    command: &OsStr,
    path: Option<&OsStr>,
    execute_access: impl Fn(&CStr) -> io::Result<()>,
) -> io::Result<CString> {
    let name = command.as_bytes();
    if name.contains(&b'/') {
        // posix_spawn interprets an explicit relative path after child chdir.
        return Ok(CString::new(name)?);
    }
    if !matches!(name, b"" | b"." | b"..")
        && let Some(path) = path.filter(|path| !path.is_empty())
    {
        for dir in env::split_paths(path) {
            let candidate = dir.join(command);
            let file = CString::new(candidate.as_os_str().as_bytes())?;
            let Ok(metadata) = fs::metadata(&candidate) else {
                continue;
            };
            if !metadata.is_file() {
                continue;
            }
            match execute_access(&file) {
                Ok(()) => {}
                // The access probe itself can be missing or refused (e.g. by
                // seccomp). Use the mode bits then; spawn still enforces access.
                Err(error)
                    if matches!(error.raw_os_error(), Some(libc::EPERM | libc::ENOSYS))
                        && metadata.permissions().mode() & 0o111 != 0 => {}
                Err(_) => continue,
            }
            // A relative match is decisive, even with a later absolute hit.
            if !dir.is_absolute() {
                return Err(invalid(format!(
                    "exec: {command:?}: cannot run executable found relative to current directory"
                )));
            }
            return Ok(file);
        }
    }
    Err(io::Error::new(
        io::ErrorKind::NotFound,
        format!("exec: {command:?}: executable file not found in $PATH"),
    ))
}

fn effective_execute_access(file: &CStr) -> io::Result<()> {
    if unsafe { libc::faccessat(libc::AT_FDCWD, file.as_ptr(), libc::X_OK, libc::AT_EACCESS) } == 0
    {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

fn c_pointers(strings: &[CString]) -> Vec<*mut libc::c_char> {
    strings
        .iter()
        .map(|s| s.as_ptr().cast_mut())
        .chain([ptr::null_mut()])
        .collect()
}

fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message.into())
}

fn posix(result: libc::c_int) -> io::Result<()> {
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(result))
    }
}

struct FileActions(libc::posix_spawn_file_actions_t);

impl FileActions {
    fn new() -> io::Result<Self> {
        let mut actions = MaybeUninit::uninit();
        posix(unsafe { libc::posix_spawn_file_actions_init(actions.as_mut_ptr()) })?;
        Ok(Self(unsafe { actions.assume_init() }))
    }
}

impl Drop for FileActions {
    fn drop(&mut self) {
        unsafe { libc::posix_spawn_file_actions_destroy(&mut self.0) };
    }
}

struct Attributes(libc::posix_spawnattr_t);

impl Attributes {
    fn new() -> io::Result<Self> {
        let mut attrs = MaybeUninit::uninit();
        posix(unsafe { libc::posix_spawnattr_init(attrs.as_mut_ptr()) })?;
        let mut attrs = Self(unsafe { attrs.assume_init() });
        let flags = libc::POSIX_SPAWN_SETPGROUP
            | libc::POSIX_SPAWN_SETSIGDEF
            | libc::POSIX_SPAWN_SETSIGMASK;
        #[cfg(target_os = "macos")]
        let flags = flags | libc::POSIX_SPAWN_CLOEXEC_DEFAULT;

        let mut defaults = MaybeUninit::uninit();
        let mut mask = MaybeUninit::uninit();
        // These signal-set functions use errno, unlike the spawn APIs.
        if unsafe {
            libc::sigfillset(defaults.as_mut_ptr()) == -1
                || libc::sigdelset(defaults.as_mut_ptr(), libc::SIGKILL) == -1
                || libc::sigdelset(defaults.as_mut_ptr(), libc::SIGSTOP) == -1
                || libc::sigemptyset(mask.as_mut_ptr()) == -1
        } {
            return Err(io::Error::last_os_error());
        }
        posix(unsafe { libc::posix_spawnattr_setsigdefault(&mut attrs.0, defaults.as_ptr()) })?;
        posix(unsafe { libc::posix_spawnattr_setsigmask(&mut attrs.0, mask.as_ptr()) })?;
        posix(unsafe { libc::posix_spawnattr_setpgroup(&mut attrs.0, 0) })?;
        posix(unsafe { libc::posix_spawnattr_setflags(&mut attrs.0, flags as libc::c_short) })?;
        Ok(attrs)
    }
}

impl Drop for Attributes {
    fn drop(&mut self) {
        unsafe { libc::posix_spawnattr_destroy(&mut self.0) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lookup_selects_first_executable_regular_file() {
        let dir = tempfile::tempdir().unwrap();
        let command = OsStr::new("tool");
        let entries = ["fifo", "no-execute", "first", "later"].map(|name| dir.path().join(name));
        for entry in &entries {
            fs::create_dir(entry).unwrap();
        }
        let fifo = CString::new(entries[0].join(command).as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o700) }, 0);
        for (entry, mode) in entries[1..].iter().zip([0o600, 0o700, 0o700]) {
            let file = entry.join(command);
            fs::write(&file, b"#!/bin/sh\nexit 0\n").unwrap();
            fs::set_permissions(file, Permissions::from_mode(mode)).unwrap();
        }
        let path = env::join_paths(&entries).unwrap();
        let first = entries[2].join(command);
        let lookup =
            |probe: &dyn Fn(&CStr) -> io::Result<()>| resolve(command, Some(&path), probe).unwrap();
        assert_eq!(
            lookup(&effective_execute_access).as_bytes(),
            first.as_os_str().as_bytes()
        );
        for errno in [libc::EPERM, libc::ENOSYS] {
            assert_eq!(
                lookup(&|_| Err(io::Error::from_raw_os_error(errno))).as_bytes(),
                first.as_os_str().as_bytes()
            );
        }
        let later_path = entries[3].join(command);
        let later = later_path.as_os_str().as_bytes();
        let deny_earlier = |file: &CStr| {
            if file.to_bytes() == later {
                Ok(())
            } else {
                Err(io::Error::from_raw_os_error(libc::EACCES))
            }
        };
        assert_eq!(lookup(&deny_earlier).as_bytes(), later);
    }

    #[test]
    fn lookup_does_not_lexically_clean_path_entries() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("target");
        fs::create_dir_all(target.join("nested")).unwrap();
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(target.join("nested"), &link).unwrap();
        let program = target.join("tool");
        fs::write(&program, b"#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(program, Permissions::from_mode(0o700)).unwrap();
        let entry = link.join("..");
        assert_eq!(
            resolve(
                OsStr::new("tool"),
                Some(entry.as_os_str()),
                effective_execute_access
            )
            .unwrap()
            .as_bytes(),
            entry.join("tool").as_os_str().as_bytes()
        );
    }
}
