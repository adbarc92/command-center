//! Who may connect (spec, "Who may connect"; approved by the owner at gate G-O4).
//!
//! Only the operator's own user on this machine, and on Windows only from the same login session
//! at the same integrity level. Every check is required:
//!
//! 1. No TCP and no HTTP: a named pipe on Windows, a Unix socket elsewhere.
//! 2. The endpoint is closed by the operating system: on Windows a pipe with a random name that
//!    refuses remote clients, whose DACL denies the NETWORK SID and grants only the user, with a
//!    mandatory label that keeps lower integrity levels out; elsewhere a 0600 socket in a 0700
//!    folder the user owns.
//! 3. Both ends check who the other is ([`check_client`] in the daemon, the server's user and
//!    executable in the client).
//! 4. A token of 32 random bytes in a file only the user can read, which `hello` must carry.
//! 5. One kind of client, with the app's powers and no more; one at a time.
//! 6. Never elevated: no daemon for an elevated or root app ([`elevated`]).
//! 7. A record of every connection and refusal in the daemon's log, never the token.

use std::io;

use crate::layout::Layout;

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
pub use unix::{connect, prepare_run_dir, Listener, Stream};
#[cfg(windows)]
pub use windows::{connect, prepare_run_dir, Listener, Stream};

#[cfg(windows)]
pub use windows::test_support;

/// Who a process is, as the operating system says.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Identity {
    /// The SID on Windows, the uid elsewhere.
    pub user: String,
    /// The integrity level's RID on Windows (8192 for an ordinary program); none elsewhere.
    pub integrity: Option<u32>,
    /// The Windows login session; none elsewhere, where one daemon serves the user's logins.
    pub login: Option<u32>,
}

impl Identity {
    /// This process.
    pub fn current() -> io::Result<Identity> {
        #[cfg(windows)]
        return windows::current_identity();
        #[cfg(unix)]
        return Ok(unix::current_identity());
    }
}

/// The server end of a connection, as the client sees it.
#[derive(Clone, Debug)]
pub struct ServerProcess {
    pub identity: Identity,
    pub pid: u32,
    pub exe: std::path::PathBuf,
}

/// The daemon's check of a client: the same user, and on Windows the same integrity level and
/// login session.
pub fn check_client(me: &Identity, peer: &Identity) -> Result<(), String> {
    if peer.user != me.user {
        return Err("the client runs as another user".to_owned());
    }
    if me.integrity.is_some() && peer.integrity != me.integrity {
        return Err(format!(
            "the client runs at another integrity level ({:?}, not {:?})",
            peer.integrity, me.integrity
        ));
    }
    if me.login.is_some() && peer.login != me.login {
        return Err("the client is in another login session".to_owned());
    }
    Ok(())
}

/// The client's check of the daemon: the same user, and its executable the one expected.
pub fn check_server(
    me: &Identity,
    server: &ServerProcess,
    expected_exe: &std::path::Path,
) -> Result<(), String> {
    if server.identity.user != me.user {
        return Err("the session host runs as another user".to_owned());
    }
    if me.login.is_some() && server.identity.login != me.login {
        return Err("the session host is in another login session".to_owned());
    }
    if me.integrity.is_some() && server.identity.integrity != me.integrity {
        return Err("the session host runs at another integrity level".to_owned());
    }
    if !same_path(&server.exe, expected_exe) {
        return Err(format!(
            "the session host is not the expected program: {}",
            server.exe.display()
        ));
    }
    Ok(())
}

fn same_path(a: &std::path::Path, b: &std::path::Path) -> bool {
    let canon = |p: &std::path::Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_owned());
    let (a, b) = (canon(a), canon(b));
    if cfg!(windows) {
        a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
    } else {
        a == b
    }
}

/// 32 random bytes, in hex.
pub fn new_token() -> io::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| io::Error::other(e.to_string()))?;
    Ok(crate::hex(&bytes))
}

/// Compared in time that does not depend on where they differ.
pub fn tokens_match(given: &str, expected: &str) -> bool {
    let (a, b) = (given.as_bytes(), expected.as_bytes());
    if a.len() != b.len() || expected.is_empty() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Make a new token and write it where only this user can read it.
pub fn write_token(layout: &Layout) -> io::Result<String> {
    let token = new_token()?;
    let path = layout.token();
    match std::fs::remove_file(&path) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    #[cfg(windows)]
    windows::create_private_file(&path, token.as_bytes())?;
    #[cfg(unix)]
    unix::create_private_file(&path, token.as_bytes())?;
    Ok(token)
}

pub fn read_token(layout: &Layout) -> io::Result<String> {
    #[cfg(unix)]
    unix::check_private_dir(&layout.run)?;
    Ok(std::fs::read_to_string(layout.token())?.trim().to_owned())
}

/// Whether this process runs elevated (a Windows administrator token) or as root.
pub fn elevated() -> bool {
    #[cfg(windows)]
    return windows::elevated();
    #[cfg(unix)]
    // SAFETY: no arguments, cannot fail.
    return unsafe { libc::geteuid() } == 0;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn me() -> Identity {
        Identity {
            user: "S-1-5-21-1".into(),
            integrity: Some(8192),
            login: Some(1),
        }
    }

    #[test]
    fn only_the_same_user_level_and_login_may_connect() {
        assert!(check_client(&me(), &me()).is_ok());
        let other_user = Identity {
            user: "S-1-5-21-2".into(),
            ..me()
        };
        assert!(check_client(&me(), &other_user).is_err());
        let low = Identity {
            integrity: Some(4096),
            ..me()
        };
        assert!(check_client(&me(), &low).is_err());
        let elevated = Identity {
            integrity: Some(12288),
            ..me()
        };
        assert!(check_client(&me(), &elevated).is_err());
        let other_login = Identity {
            login: Some(2),
            ..me()
        };
        assert!(check_client(&me(), &other_login).is_err());
        // macOS and Linux: there is only the uid to compare.
        let unix_me = Identity {
            user: "501".into(),
            integrity: None,
            login: None,
        };
        assert!(check_client(&unix_me, &unix_me).is_ok());
        let unix_other = Identity {
            user: "502".into(),
            ..unix_me.clone()
        };
        assert!(check_client(&unix_me, &unix_other).is_err());
    }

    #[test]
    fn tokens_are_random_and_compared_whole() {
        let a = new_token().unwrap();
        let b = new_token().unwrap();
        assert_eq!(a.len(), 64);
        assert_ne!(a, b);
        assert!(tokens_match(&a, &a.clone()));
        assert!(!tokens_match(&b, &a));
        assert!(!tokens_match(&a[..63], &a));
        assert!(!tokens_match("", ""), "no token is never a match");
    }

    #[test]
    fn the_client_checks_the_server_is_the_expected_program() {
        let exe = std::env::current_exe().unwrap();
        let server = ServerProcess {
            identity: Identity::current().unwrap(),
            pid: std::process::id(),
            exe: exe.clone(),
        };
        let me = Identity::current().unwrap();
        assert!(check_server(&me, &server, &exe).is_ok());
        let elsewhere = exe.with_file_name("somebody-else");
        assert!(check_server(&me, &server, &elsewhere).is_err());
        let impostor = ServerProcess {
            identity: Identity {
                user: "someone else".into(),
                ..me.clone()
            },
            ..server
        };
        assert!(check_server(&me, &impostor, &exe).is_err());
    }
}
