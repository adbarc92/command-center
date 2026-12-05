//! Bringing the main window's page back after the web view's processes have died.
//!
//! The terminals live in this process, so they survive whatever happens to the page; but without
//! one the operator cannot reach them.
//!
//! On Windows the web view reports it. A page whose own process has ended is loaded again. A web view
//! whose browser process has ended cannot be used again, nor one whose page has stopped responding, and
//! Tauri cannot put another into the same window: a new window takes the old one's place, size and
//! visibility, under a label of its own (a label is spent if its web view cannot be made). The old
//! window stays, and can be closed, until the new one has a web view. Nothing is said to a terminal:
//! a page attaches to the live ones whenever it loads. The decisions are in `policy`.
//!
//! On macOS Tauri loads the page again by itself when its process has ended, and there is no other
//! process to lose. On Linux nothing is done.

#[cfg(any(windows, test))]
mod policy;
#[cfg(windows)]
mod windows;

#[cfg(windows)]
pub use self::windows::{is_replacing, loaded, main_window, page, start, stop, wanted};
#[cfg(not(windows))]
pub use elsewhere::{is_replacing, loaded, main_window, page, start, stop, wanted};

/// The label Tauri gives the window declared in `tauri.conf.json`. Those that replace it are
/// called this, a hyphen and a number; `capabilities/default.json` names both.
const FIRST_WINDOW: &str = "main";

#[cfg(not(windows))]
mod elsewhere {
    use tauri::AppHandle;

    pub fn main_window(_app: &AppHandle) -> String {
        super::FIRST_WINDOW.to_owned()
    }

    pub fn page(_app: &AppHandle) -> String {
        super::FIRST_WINDOW.to_owned()
    }

    pub fn is_replacing(_app: &AppHandle) -> bool {
        false
    }

    pub fn start(_app: &AppHandle) {}

    pub fn loaded(_app: &AppHandle, _label: &str) {}

    pub fn wanted(_app: &AppHandle) {}

    pub fn stop(_app: &AppHandle) {}
}

#[cfg(test)]
mod tests {
    /// A window the capability does not name gets no events: its terminals would stay empty.
    #[test]
    fn the_capability_names_the_first_window_and_those_that_replace_it() {
        let capability = include_str!("../../capabilities/default.json");
        let capability: serde_json::Value = serde_json::from_str(capability).unwrap();
        let replacements = format!("{}-*", super::FIRST_WINDOW);
        assert_eq!(
            capability["windows"],
            serde_json::json!([super::FIRST_WINDOW, replacements])
        );
    }
}
