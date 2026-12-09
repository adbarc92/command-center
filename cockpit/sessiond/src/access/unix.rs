//! macOS and Linux: a 0600 socket in a 0700 folder the user owns, and the peer's uid at both ends.

use std::fs::OpenOptions;
use std::io::{self, Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::io::AsRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};

use super::{Identity, ServerProcess};
use crate::layout::Layout;

fn uid() -> u32 {
    // SAFETY: no arguments, cannot fail.
    unsafe { libc::geteuid() }
}

pub fn current_identity() -> Identity {
    Identity {
        user: uid().to_string(),
        integrity: None,
        login: None,
    }
}

/// The folder must be a real folder (not a link), the user's, and closed to everyone else.
pub fn check_private_dir(dir: &Path) -> io::Result<()> {
    let meta = std::fs::symlink_metadata(dir)?;
    if !meta.is_dir() {
        return Err(io::Error::other(format!(
            "{} is not a folder",
            dir.display()
        )));
    }
    if meta.uid() != uid() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("{} belongs to another user", dir.display()),
        ));
    }
    if meta.mode() & 0o077 != 0 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("{} is open to others", dir.display()),
        ));
    }
    Ok(())
}

/// Make the socket's folder 0700 if it is not there, and refuse one that is not private.
pub fn prepare_run_dir(layout: &Layout) -> io::Result<()> {
    std::fs::create_dir_all(&layout.dir)?;
    if let Some(parent) = layout.run.parent() {
        std::fs::create_dir_all(parent)?;
    }
    match std::fs::DirBuilder::new().mode(0o700).create(&layout.run) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e),
    }
    check_private_dir(&layout.run)
}

/// Created 0600 in one step, never over a file someone else made.
pub fn create_private_file(path: &Path, contents: &[u8]) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        check_private_dir(dir)?;
    }
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(contents)?;
    file.sync_all()
}

/// One end of a connection. Clones share the socket.
pub struct Stream(UnixStream);

impl Stream {
    pub fn try_clone(&self) -> io::Result<Stream> {
        self.0.try_clone().map(Stream)
    }

    pub fn shutdown(&self) {
        let _ = self.0.shutdown(std::net::Shutdown::Both);
    }

    /// The daemon's view of the client: its uid, as the kernel says.
    pub fn peer_identity(&self) -> io::Result<Identity> {
        let (uid, _) = peer(&self.0)?;
        Ok(Identity {
            user: uid.to_string(),
            integrity: None,
            login: None,
        })
    }

    /// The client's view of the daemon.
    pub fn server_process(&self) -> io::Result<ServerProcess> {
        let (uid, pid) = peer(&self.0)?;
        let pid = pid.ok_or_else(|| io::Error::other("the system does not say who the peer is"))?;
        Ok(ServerProcess {
            identity: Identity {
                user: uid.to_string(),
                integrity: None,
                login: None,
            },
            pid,
            exe: exe_of(pid)?,
        })
    }
}

impl Read for Stream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.0.read(buf)
    }
}

impl Write for Stream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.write(buf)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

#[cfg(target_os = "linux")]
fn peer(stream: &UnixStream) -> io::Result<(u32, Option<u32>)> {
    let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: a valid socket and a buffer of the size given.
    let ok = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast(),
            &mut len,
        )
    };
    if ok != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((cred.uid, u32::try_from(cred.pid).ok()))
}

#[cfg(not(target_os = "linux"))]
fn peer(stream: &UnixStream) -> io::Result<(u32, Option<u32>)> {
    let (mut uid, mut gid) = (0, 0);
    // SAFETY: a valid socket, plain out-parameters.
    if unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let mut pid: libc::pid_t = 0;
    let mut len = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
    // SOL_LOCAL (0), LOCAL_PEERPID (2): macOS's.
    // SAFETY: a valid socket and a buffer of the size given.
    let ok = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            0,
            2,
            (&mut pid as *mut libc::pid_t).cast(),
            &mut len,
        )
    };
    let pid = (ok == 0).then(|| u32::try_from(pid).ok()).flatten();
    Ok((uid, pid))
}

#[cfg(target_os = "linux")]
fn exe_of(pid: u32) -> io::Result<PathBuf> {
    std::fs::read_link(format!("/proc/{pid}/exe"))
}

#[cfg(target_os = "macos")]
fn exe_of(pid: u32) -> io::Result<PathBuf> {
    let mut buf = vec![0u8; 4096];
    // SAFETY: the buffer is as long as the call is told.
    let len = unsafe {
        libc::proc_pidpath(
            pid as libc::c_int,
            buf.as_mut_ptr().cast(),
            buf.len() as u32,
        )
    };
    if len <= 0 {
        return Err(io::Error::last_os_error());
    }
    buf.truncate(len as usize);
    use std::os::unix::ffi::OsStringExt;
    Ok(PathBuf::from(std::ffi::OsString::from_vec(buf)))
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn exe_of(_pid: u32) -> io::Result<PathBuf> {
    Err(io::Error::other("not supported on this system"))
}

/// The daemon's end.
pub struct Listener {
    inner: UnixListener,
    path: PathBuf,
}

impl Listener {
    /// Called with the lock held, so a socket file already there is a dead daemon's.
    pub fn bind(layout: &Layout) -> io::Result<Listener> {
        check_private_dir(&layout.run)?;
        let path = layout.socket();
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        let inner = UnixListener::bind(&path)?;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
        Ok(Listener { inner, path })
    }

    pub fn endpoint(&self) -> String {
        self.path.to_string_lossy().into_owned()
    }

    pub fn accept(&self) -> io::Result<Stream> {
        self.inner.accept().map(|(stream, _)| Stream(stream))
    }
}

pub fn connect(endpoint: &str) -> io::Result<Stream> {
    let path = Path::new(endpoint);
    if !path.is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "not a session host's socket",
        ));
    }
    if let Some(dir) = path.parent() {
        check_private_dir(dir)?;
    }
    UnixStream::connect(path).map(Stream)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_open_to_others_is_refused() {
        let base = std::env::temp_dir().join(format!("sessiond-dir-{}", std::process::id()));
        let layout = Layout::at(&base, "user", base.join("run"));
        prepare_run_dir(&layout).unwrap();
        assert_eq!(
            std::fs::metadata(&layout.run).unwrap().mode() & 0o777,
            0o700
        );
        std::fs::set_permissions(&layout.run, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(
            prepare_run_dir(&layout).is_err(),
            "a folder others can read"
        );
        assert!(Listener::bind(&layout).is_err());
        std::fs::set_permissions(&layout.run, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(prepare_run_dir(&layout).is_ok());
        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn the_token_is_created_0600_and_never_over_an_existing_file() {
        let base = std::env::temp_dir().join(format!("sessiond-tok-{}", std::process::id()));
        let layout = Layout::at(&base, "user", base.join("run"));
        prepare_run_dir(&layout).unwrap();
        let path = layout.token();
        create_private_file(&path, b"secret").unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().mode() & 0o777, 0o600);
        assert!(create_private_file(&path, b"again").is_err(), "O_EXCL");
        let _ = std::fs::remove_dir_all(base);
    }
}
