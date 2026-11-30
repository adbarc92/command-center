//! Closing the window must not end the sessions running inside it.
//!
//! With at least one live pty, a close request on the main window is refused: the window is
//! hidden and a tray icon takes its place, with a menu to bring the window back or to quit for
//! real. With no live pty, closing does what it always did — the window closes and the app
//! exits through the normal `ExitRequested` teardown.
//!
//! The tray icon exists only while the window is hidden. If it cannot be created the window is
//! minimised instead, so there is always a way back to it — and on Linux it is always minimised,
//! because there an icon can be created without an error on a desktop that shows none.

use std::sync::{Arc, Mutex};

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Window, WindowEvent};

use crate::pty::PtyHost;

/// The label Tauri gives the window declared in `tauri.conf.json`.
pub const MAIN_WINDOW: &str = "main";

const TRAY_ID: &str = "command-center";
const SHOW_ID: &str = "tray-show";
const QUIT_ID: &str = "tray-quit";
const APP_NAME: &str = "Command Center";
/// Whether a tray icon that was created without an error can be seen. On Linux that takes an
/// app-indicator host, which many desktops do not run, and nothing reports that there is none.
const TRAY_IS_CERTAIN: bool = cfg!(any(windows, target_os = "macos"));

/// Tauri-managed: the tray's Quit item, kept so its label can follow the live-session count.
#[derive(Default)]
pub struct TrayState {
    quit_item: Mutex<Option<MenuItem<tauri::Wry>>>,
}

/// The Quit item's label: it says what quitting will cost.
pub fn quit_label(live_sessions: usize) -> String {
    match live_sessions {
        0 => "Quit".to_owned(),
        1 => "Quit (ends 1 live session)".to_owned(),
        n => format!("Quit (ends {n} live sessions)"),
    }
}

fn tooltip(live_sessions: usize) -> String {
    match live_sessions {
        0 => APP_NAME.to_owned(),
        1 => format!("{APP_NAME} — 1 live session"),
        n => format!("{APP_NAME} — {n} live sessions"),
    }
}

fn live_sessions(app: &AppHandle) -> usize {
    app.state::<Arc<PtyHost>>().live_count()
}

/// Builder hook: keep the app alive behind a tray icon when the main window is closed while
/// sessions are running.
pub fn on_window_event(window: &Window, event: &WindowEvent) {
    let WindowEvent::CloseRequested { api, .. } = event else {
        return;
    };
    if window.label() != MAIN_WINDOW {
        return;
    }
    let app = window.app_handle();
    let live = live_sessions(app);
    if live == 0 {
        return;
    }

    api.prevent_close();
    let tray = show_tray(app, live);
    if let Err(e) = &tray {
        log::warn!("tray: cannot create the tray icon ({e}); minimising instead");
    }
    if may_hide(tray.is_ok(), TRAY_IS_CERTAIN) {
        let _ = window.hide();
    } else {
        // Hiding could strand the window: keep it reachable on the taskbar.
        let _ = window.minimize();
    }
}

/// Whether the window may be hidden, given whether its tray icon was created and whether this is
/// a desktop where that proves the icon can be seen.
fn may_hide(tray_created: bool, tray_is_certain: bool) -> bool {
    tray_created && tray_is_certain
}

/// Create the tray icon, or make the existing one visible again.
fn show_tray(app: &AppHandle, live: usize) -> tauri::Result<()> {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        tray.set_visible(true)?;
        refresh(app);
        return Ok(());
    }

    let show = MenuItem::with_id(app, SHOW_ID, format!("Show {APP_NAME}"), true, None::<&str>)?;
    let quit = MenuItem::with_id(app, QUIT_ID, quit_label(live), true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(tooltip(live))
        .menu(&menu)
        // A left click brings the window back; the menu is on the right click.
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            SHOW_ID => show_main_window(app),
            // Runs the ordinary `ExitRequested` teardown, which ends the live sessions.
            QUIT_ID => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;

    *app.state::<TrayState>().quit_item.lock().unwrap() = Some(quit);
    Ok(())
}

/// Show, restore and focus the main window, and put the tray icon away.
pub fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_visible(false);
    }
}

/// Bring the Quit label and the tooltip up to date. Called whenever a session starts or ends;
/// a no-op until the tray has been created.
pub fn refresh(app: &AppHandle) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    let live = live_sessions(app);
    // Take the item out from under the lock first. Menu and tray calls run on the main thread
    // and block the caller until they have; this is called from pty threads, and the main
    // thread takes the same lock in `show_tray`. Holding it across the call would deadlock.
    let quit = app.state::<TrayState>().quit_item.lock().unwrap().clone();
    if let Some(quit) = quit {
        let _ = quit.set_text(quit_label(live));
    }
    let _ = tray.set_tooltip(Some(tooltip(live)));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_quit_label_says_how_many_sessions_it_ends() {
        assert_eq!(quit_label(0), "Quit");
        assert_eq!(quit_label(1), "Quit (ends 1 live session)");
        assert_eq!(quit_label(2), "Quit (ends 2 live sessions)");
        assert_eq!(quit_label(17), "Quit (ends 17 live sessions)");
    }

    #[test]
    fn the_window_is_only_hidden_behind_an_icon_that_is_certain_to_be_there() {
        assert!(may_hide(true, true));
        assert!(!may_hide(false, true));
        // Linux: created without an error, and shown nowhere.
        assert!(!may_hide(true, false));
        assert!(!may_hide(false, false));
        assert_eq!(
            TRAY_IS_CERTAIN,
            cfg!(any(windows, target_os = "macos")),
            "only where the system itself shows tray icons"
        );
    }

    #[test]
    fn the_tooltip_names_the_app_and_its_live_sessions() {
        assert_eq!(tooltip(0), "Command Center");
        assert_eq!(tooltip(1), "Command Center — 1 live session");
        assert_eq!(tooltip(3), "Command Center — 3 live sessions");
    }
}
