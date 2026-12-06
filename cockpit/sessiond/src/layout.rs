//! Where the daemon's files are.
//!
//! `<data>` is the app's local data folder, named by the app identifier, so the test build
//! (`com.vantage.chattest`) never meets the daily copy's daemon. Under it:
//!
//! - `sessiond/<login>/`: the lock, `endpoint.json`, the log and (on Windows) the token. `<login>`
//!   is the Windows session id, so the same user's console and remote-desktop logins each have
//!   their own daemon; on macOS and Linux it is `user`.
//! - `sessiond/builds/<build id>/`: the copies the daemon runs from.
//!
//! On macOS and Linux the socket and the token are in a folder of their own with mode 0700
//! (`$XDG_RUNTIME_DIR` on Linux, `$TMPDIR` on macOS, else `<data>/run`).

use std::path::{Path, PathBuf};

#[derive(Clone, Debug)]
pub struct Layout {
    /// `<data>/sessiond/<login>`.
    pub dir: PathBuf,
    /// `<data>/sessiond/builds`.
    pub builds: PathBuf,
    /// The socket's folder on macOS and Linux; `dir` on Windows.
    pub run: PathBuf,
}

impl Layout {
    pub fn new(data: &Path) -> Layout {
        let login = login_id();
        #[cfg(windows)]
        let run = data.join("sessiond").join(&login);
        #[cfg(not(windows))]
        let run = run_base(data).join(format!("vantage-sessiond-{}", short_hash(data)));
        Layout::at(data, &login, run)
    }

    /// A layout under `data` for login `login`, with the socket's folder `run`.
    pub fn at(data: &Path, login: &str, run: PathBuf) -> Layout {
        let root = data.join("sessiond");
        Layout {
            dir: root.join(login),
            builds: root.join("builds"),
            run,
        }
    }

    pub fn lock(&self) -> PathBuf {
        self.dir.join("lock")
    }

    pub fn endpoint_file(&self) -> PathBuf {
        self.dir.join("endpoint.json")
    }

    pub fn token(&self) -> PathBuf {
        self.run.join("token")
    }

    pub fn log(&self) -> PathBuf {
        self.dir.join("sessiond.log")
    }

    /// The Unix socket. Unused on Windows, whose pipe has a random name.
    pub fn socket(&self) -> PathBuf {
        self.run.join("s")
    }
}

/// This login session: the Windows session id, or `user` where one daemon serves every login of
/// the user.
pub fn login_id() -> String {
    #[cfg(windows)]
    {
        let mut session = 0u32;
        // SAFETY: plain out-parameter.
        let ok = unsafe {
            windows_sys::Win32::System::RemoteDesktop::ProcessIdToSessionId(
                std::process::id(),
                &mut session,
            )
        };
        if ok != 0 {
            return session.to_string();
        }
        "0".to_owned()
    }
    #[cfg(not(windows))]
    {
        "user".to_owned()
    }
}

#[cfg(not(windows))]
fn run_base(data: &Path) -> PathBuf {
    let var = if cfg!(target_os = "macos") {
        "TMPDIR"
    } else {
        "XDG_RUNTIME_DIR"
    };
    std::env::var_os(var)
        .map(PathBuf::from)
        .filter(|dir| dir.is_absolute() && dir.is_dir())
        .unwrap_or_else(|| data.join("run"))
}

/// A short, stable name for `data`, so two app identifiers never share a socket folder, and the
/// socket's path stays under macOS's 104-byte limit.
#[cfg(not(windows))]
fn short_hash(data: &Path) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(data.to_string_lossy().as_bytes());
    crate::hex(&digest[..6])
}
