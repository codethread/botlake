use napi::{Env, Error, Result, Task};
use std::{
    fs::{File, OpenOptions},
    io,
    os::{
        fd::{AsRawFd, IntoRawFd},
        unix::fs::OpenOptionsExt,
    },
};

pub struct AcquireLease(pub String);

impl Task for AcquireLease {
    type Output = Option<File>;
    type JsValue = Option<i32>;

    fn compute(&mut self) -> Result<Self::Output> {
        try_exclusive(&self.0).map_err(|e| Error::from_reason(format!("lock {}: {e}", self.0)))
    }

    fn resolve(&mut self, _: Env, file: Self::Output) -> Result<Self::JsValue> {
        Ok(file.map(IntoRawFd::into_raw_fd))
    }
}

fn try_exclusive(path: &str) -> io::Result<Option<File>> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_CLOEXEC)
        .open(path)?;
    // SAFETY: file owns the open descriptor throughout this synchronous syscall.
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
        return Ok(Some(file));
    }
    let error = io::Error::last_os_error();
    if error.kind() == io::ErrorKind::WouldBlock {
        Ok(None)
    } else {
        Err(error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locked_fd_is_close_on_exec() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("lease");
        let lock = try_exclusive(path.to_str().unwrap()).unwrap().unwrap();
        // SAFETY: lock owns the queried descriptor.
        let flags = unsafe { libc::fcntl(lock.as_raw_fd(), libc::F_GETFD) };
        assert!(flags >= 0);
        assert_ne!(flags & libc::FD_CLOEXEC, 0);
    }
}
