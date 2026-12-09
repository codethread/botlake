use std::path::Path;
use std::{fs, io};

pub(super) fn members(leader: libc::pid_t) -> io::Result<usize> {
    scan(Path::new("/proc"), leader, |path| fs::read(path))
}

fn scan(
    proc: &Path,
    leader: libc::pid_t,
    read_stat: impl Fn(&Path) -> io::Result<Vec<u8>>,
) -> io::Result<usize> {
    let mut count = 0;
    for entry in fs::read_dir(proc)? {
        let entry = entry?;
        let name = entry.file_name();
        let Ok(pid) = name.to_string_lossy().parse::<i32>() else {
            continue;
        };
        let path = entry.path().join("stat");
        let stat = match read_stat(&path) {
            Ok(bytes) => bytes,
            // Gone before open (ENOENT), or between open and read (ESRCH).
            Err(e) if matches!(e.raw_os_error(), Some(libc::ENOENT | libc::ESRCH)) => continue,
            Err(e) => return Err(e),
        };
        let (zombie, pgid) = status(&stat).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("malformed {}", path.display()),
            )
        })?;
        if pgid == leader && !(pid == leader && zombie) {
            count += 1;
        }
    }
    Ok(count)
}

// comm may contain spaces, ')' and non-UTF-8. Only the suffix is textual.
fn status(stat: &[u8]) -> Option<(bool, libc::pid_t)> {
    let end = stat.iter().rposition(|b| *b == b')')?;
    let mut fields = stat[end + 1..]
        .split(|b| b.is_ascii_whitespace())
        .filter(|s| !s.is_empty());
    let [state] = fields.next()? else { return None };
    let pgid = std::str::from_utf8(fields.nth(1)?).ok()?.parse().ok()?;
    Some((*state == b'Z', pgid))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn group_scan_skips_vanished_stat_entries_but_reports_other_io_errors() {
        let proc = tempfile::tempdir().unwrap();
        for pid in ["101", "102", "103"] {
            fs::create_dir(proc.path().join(pid)).unwrap();
        }
        let read = |path: &Path, errno| match path.parent().unwrap().file_name().unwrap().to_str() {
            Some("101") => Err(io::Error::from_raw_os_error(errno)),
            Some("102") => Err(io::Error::from_raw_os_error(libc::ENOENT)),
            Some("103") => Ok(b"103 (still here) R 1 100 100\n".to_vec()),
            _ => panic!("unexpected stat path {path:?}"),
        };
        assert_eq!(scan(proc.path(), 100, |p| read(p, libc::ESRCH)).unwrap(), 1);
        let denied = scan(proc.path(), 100, |p| read(p, libc::EACCES)).unwrap_err();
        assert_eq!(denied.raw_os_error(), Some(libc::EACCES));
    }

    #[test]
    fn parse_group_after_last_parenthesis() {
        assert_eq!(status(b"123 (a ) \xff) Z 100 22 1"), Some((true, 22)));
        assert_eq!(status(b"123 (a) R 100 x"), None);
    }
}
