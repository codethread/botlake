use std::{ffi::CStr, io, mem::MaybeUninit, path::Path, ptr};

pub fn home() -> io::Result<String> {
    // SAFETY: geteuid has no preconditions.
    let uid = unsafe { libc::geteuid() };
    let mut buffer = vec![0u8; 16 * 1024];
    loop {
        let mut entry = MaybeUninit::<libc::passwd>::uninit();
        let mut result = ptr::null_mut();
        // SAFETY: entry, result and buffer are valid writable storage for the call. On success
        // entry's strings borrow buffer, which stays alive until the home is copied below.
        let code = unsafe {
            libc::getpwuid_r(
                uid,
                entry.as_mut_ptr(),
                buffer.as_mut_ptr().cast(),
                buffer.len(),
                &mut result,
            )
        };
        if code == libc::ERANGE {
            buffer.resize(buffer.len() * 2, 0);
            continue;
        }
        if code != 0 {
            return Err(io::Error::from_raw_os_error(code));
        }
        if result.is_null() {
            return Err(io::Error::new(io::ErrorKind::NotFound, "no passwd entry"));
        }
        // SAFETY: getpwuid_r returned a non-null result and initialized entry.
        let dir = unsafe { entry.assume_init().pw_dir };
        if dir.is_null() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "no home in passwd entry",
            ));
        }
        // SAFETY: pw_dir is a NUL-terminated string in the live result buffer.
        let home = unsafe { CStr::from_ptr(dir) }
            .to_str()
            .map_err(io::Error::other)?;
        if !Path::new(home).is_absolute() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "account home is not absolute",
            ));
        }
        return Ok(home.to_owned());
    }
}
