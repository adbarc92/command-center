//! The lock that keeps the daemon to one per login session: a file in the user's own folder, held
//! open for the daemon's life. Not a named mutex: its name would be predictable, and another
//! user in the same login session could take it first.

use std::fs::{File, OpenOptions};
use std::io;
use std::path::Path;

/// Held while it exists; the operating system lets go of it when the process ends, however.
pub struct DaemonLock {
    _file: File,
}

impl DaemonLock {
    /// The lock, or `None` if another process holds it.
    pub fn try_acquire(path: &Path) -> io::Result<Option<DaemonLock>> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        imp::try_acquire(path).map(|file| file.map(|file| DaemonLock { _file: file }))
    }

    /// Whether some process holds the lock now.
    pub fn is_held(path: &Path) -> bool {
        path.exists() && matches!(Self::try_acquire(path), Ok(None))
    }
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::os::windows::fs::OpenOptionsExt;

    const ERROR_SHARING_VIOLATION: i32 = 32;
    const ERROR_LOCK_VIOLATION: i32 = 33;

    /// Opened with no sharing at all: nobody else can open the file while it is held.
    pub fn try_acquire(path: &Path) -> io::Result<Option<File>> {
        match OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .share_mode(0)
            .open(path)
        {
            Ok(file) => Ok(Some(file)),
            Err(e)
                if matches!(
                    e.raw_os_error(),
                    Some(ERROR_SHARING_VIOLATION) | Some(ERROR_LOCK_VIOLATION)
                ) =>
            {
                Ok(None)
            }
            Err(e) => Err(e),
        }
    }
}

#[cfg(unix)]
mod imp {
    use super::*;
    use std::os::unix::fs::OpenOptionsExt;
    use std::os::unix::io::AsRawFd;

    pub fn try_acquire(path: &Path) -> io::Result<Option<File>> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(path)?;
        // SAFETY: a valid descriptor, plain flags.
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
            return Ok(Some(file));
        }
        let e = io::Error::last_os_error();
        if e.kind() == io::ErrorKind::WouldBlock {
            return Ok(None);
        }
        Err(e)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn of_two_starters_one_wins() {
        let dir = std::env::temp_dir().join(format!("sessiond-lock-{}", std::process::id()));
        let path = dir.join("lock");
        let first = DaemonLock::try_acquire(&path).unwrap();
        assert!(first.is_some());
        assert!(
            DaemonLock::try_acquire(&path).unwrap().is_none(),
            "the second"
        );
        assert!(DaemonLock::is_held(&path));
        drop(first);
        assert!(!DaemonLock::is_held(&path));
        assert!(
            DaemonLock::try_acquire(&path).unwrap().is_some(),
            "once let go"
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}
