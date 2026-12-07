//! The session daemon, `vantage-sessiond`: it owns the terminals so that they keep running when
//! the app quits. A GUI-subsystem program on Windows, so it has no console. See the `sessiond`
//! crate (`cockpit/sessiond`) and `docs/superpowers/specs/session-daemon-design.md`.
#![windows_subsystem = "windows"]

fn main() {
    std::process::exit(sessiond::launch::daemon_main());
}
