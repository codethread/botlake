use napi::{Error, Result};
use napi_derive::napi;
use std::io;
use std::os::fd::{AsRawFd, IntoRawFd};

#[napi(object)]
pub struct CapturePipe {
    pub read_fd: i32,
    pub write_fd: i32,
}

/// Ownership of both close-on-exec descriptors goes to JS. Only the reader is nonblocking.
#[napi(catch_unwind)]
pub fn open_capture_pipe() -> Result<CapturePipe> {
    pipe().map_err(|e| Error::from_reason(format!("open install capture pipe: {e}")))
}

fn pipe() -> io::Result<CapturePipe> {
    let (reader, writer) = io::pipe()?;
    let fd = reader.as_raw_fd();
    // SAFETY: the descriptor stays owned and open until both fcntls finish.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags == -1 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } == -1 {
        return Err(io::Error::last_os_error());
    }
    Ok(CapturePipe {
        read_fd: reader.into_raw_fd(),
        write_fd: writer.into_raw_fd(),
    })
}
