//! Vantage's session daemon and the terminal host it shares with the app.
//!
//! Design: `docs/superpowers/specs/session-daemon-design.md`. The daemon (`vantage-sessiond`) is
//! a small program the app starts on demand. It owns the terminals, so that they keep running when
//! the app quits, crashes or is updated, and the app reconnects to it the way a reloaded page
//! does: list, snapshot, follow.
//!
//! - [`pty`]: the terminal host, used in-process by the app or inside the daemon.
//! - [`proto`]: the NDJSON messages between the app and the daemon.
//! - [`access`]: who may connect: the endpoint the OS closes to everyone else, the peer checks at
//!   both ends, and the token.
//! - [`layout`], [`lock`]: where the daemon's files are, and the lock that keeps it to one.
//! - [`server`], [`client`]: the two ends.
//! - [`launch`]: the copy the daemon runs from, and starting it detached.
//! - [`secrets`]: the variables a keyed start sets last, keys included.
//!
//! This first slice hosts terminals only; chats stay in the app (see the PR for what is left).

pub mod access;
pub mod client;
pub mod launch;
pub mod layout;
pub mod lock;
pub mod proto;
pub mod pty;
pub mod secrets;
pub mod server;

/// Milliseconds since the Unix epoch.
pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Lowercase hex of `bytes`.
pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
