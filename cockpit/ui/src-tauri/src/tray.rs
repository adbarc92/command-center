//! Closing the window must not end the sessions running inside it.
//!
//! With at least one live pty, a close request on the main window is refused: the window is
//! hidden and a tray icon takes its place, with a menu to bring the window back or to quit for
//! real. With no live pty, closing does what it always did — the window closes and the app
//! exits through the normal `ExitRequested` teardown.
//!
//! The tray icon is shown while the window is hidden, and put away when it comes back. The window
//! is hidden first: on Windows showing an icon waits for the taskbar, which can be busy. If there is
//! then no icon, the window comes back and the operator is asked instead: quit, or keep the sessions
//! running in a minimised window. So there is always a way back to the window and a way to quit. No
//! icon means that making one failed or, on Windows, where that succeeds with or without a taskbar,
//! that the taskbar does not have it. On Linux the question is always asked, the window stays, and
//! no icon is ever made: one can be created without an error on a desktop that shows none, and
//! without an indicator library creating one panics.
//!
//! The icon's tooltip and its menu also say how many sessions are waiting for the operator. The
//! page works that out (`tray_set_waiting`); this only shows it. Choosing that item brings the
//! window back and tells the page (`WAITING_EVENT`), which goes to a session that waits.
//!
//! The page is also told whether the window is shown (`SHOWN_EVENT`, `window_is_shown`). Hiding or
//! minimising the window does not tell WebView2: `document.hidden` stays `false` in the tray.

use std::sync::atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow, Window, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

use crate::agent_host::channels::Channels;
use crate::pty::Terminals;
use crate::recovery;

const TRAY_ID: &str = "command-center";
const SHOW_ID: &str = "tray-show";
const WAITING_ID: &str = "tray-waiting";
const QUIT_ID: &str = "tray-quit";
const END_ID: &str = "tray-end-sessions";
/// Sent to the page when the tray's "waiting for you" is chosen. See `alert-port.ts`.
const WAITING_EVENT: &str = "tray-waiting";
/// Sent to the page, with whether the main window is shown, whenever that may have changed. See `api.ts`.
const SHOWN_EVENT: &str = "window-shown";
const APP_NAME: &str = "Vantage";
/// Whether a tray icon that `show_tray` has shown without an error can be seen. On Linux that takes
/// an app-indicator host, which many desktops do not run, and nothing reports that there is none.
const TRAY_IS_CERTAIN: bool = cfg!(any(windows, target_os = "macos"));

/// Tauri-managed: the tray's Quit item, kept so its label can follow the live-session count, the
/// waiting item and count likewise, whether the quit question is open, and what the page was last
/// told of the window.
#[derive(Default)]
pub struct TrayState {
    quit_item: Mutex<Option<MenuItem<tauri::Wry>>>,
    waiting_item: Mutex<Option<MenuItem<tauri::Wry>>>,
    waiting: AtomicUsize,
    asking: Asking,
    told: Told,
    /// Spec (Remote Control): notify the operator once the first time closing hides/minimises
    /// only because Remote Control is on.
    remote_keep_notified: AtomicBool,
}

/// The Quit item's label: it says what quitting will cost.
pub fn quit_label(live_sessions: usize) -> String {
    match live_sessions {
        0 => "Quit".to_owned(),
        1 => "Quit (ends 1 live session)".to_owned(),
        n => format!("Quit (ends {n} live sessions)"),
    }
}

/// The Quit item's label when the session daemon keeps the sessions running.
pub fn keep_label(live_sessions: usize) -> String {
    match live_sessions {
        0 => "Quit".to_owned(),
        1 => "Quit (1 session keeps running)".to_owned(),
        n => format!("Quit ({n} sessions keep running)"),
    }
}

/// The Quit item's label, as this app hosts its sessions. With the session daemon, the count is
/// of its terminals: chats still end with the app. When Remote Control is on, say that Quit stops
/// it too.
fn quit_text(app: &AppHandle, live_sessions: usize) -> String {
    let remote = crate::remote::is_listening(app);
    let base = match app
        .try_state::<Arc<Terminals>>()
        .filter(|terminals| terminals.keeps_sessions())
    {
        Some(terminals) => keep_label(terminals.live_count()),
        None => quit_label(live_sessions),
    };
    quit_label_with_remote(base, remote)
}

pub fn quit_label_with_remote(base: String, remote_on: bool) -> String {
    if !remote_on {
        return base;
    }
    if base == "Quit" {
        "Quit (stops Remote Control)".to_owned()
    } else if let Some(inner) = base.strip_suffix(')') {
        format!("{inner}, stops Remote Control)")
    } else {
        format!("{base} (stops Remote Control)")
    }
}

fn keeps_sessions(app: &AppHandle) -> bool {
    app.try_state::<Arc<Terminals>>()
        .is_some_and(|terminals| terminals.keeps_sessions())
}

/// The waiting item's label. It brings the window back, so it is only offered with something there.
fn waiting_label(waiting: usize) -> String {
    match waiting {
        0 => "Nothing waiting for you".to_owned(),
        n => format!("{n} waiting for you"),
    }
}

fn tooltip(live_sessions: usize, waiting: usize) -> String {
    let live = match live_sessions {
        0 => APP_NAME.to_owned(),
        1 => format!("{APP_NAME} — 1 live session"),
        n => format!("{APP_NAME} — {n} live sessions"),
    };
    match (live_sessions, waiting) {
        (_, 0) => live,
        (0, n) => format!("{APP_NAME} — {n} waiting"),
        (_, n) => format!("{live}, {n} waiting"),
    }
}

fn waiting(app: &AppHandle) -> usize {
    app.state::<TrayState>().waiting.load(Ordering::SeqCst)
}

/// The page's count of sessions waiting for the operator, for the tooltip and the menu.
#[tauri::command]
pub async fn tray_set_waiting(app: AppHandle, count: usize) {
    app.state::<TrayState>()
        .waiting
        .store(count, Ordering::SeqCst);
    refresh(&app);
}

/// Running terminals, and the chats that quitting would cut off: a turn running or a card pending.
fn live_sessions(app: &AppHandle) -> usize {
    let chats = app
        .try_state::<Arc<Channels>>()
        .map_or(0, |chats| chats.busy_count());
    let terminals = app
        .try_state::<Arc<Terminals>>()
        .map_or(0, |terminals| terminals.live_count());
    terminals + chats
}

/// Builder hook: keep the app alive behind a tray icon when the main window is closed while
/// sessions are running.
pub fn on_window_event(window: &Window, event: &WindowEvent) {
    let app = window.app_handle();
    if window.label() != recovery::main_window(app) {
        // One that is to replace the main window, and is not shown yet, or has just been replaced.
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
        }
        return;
    }
    if may_change_what_is_shown(event) {
        tell_page(app);
    }
    let api = match event {
        WindowEvent::CloseRequested { api, .. } => api,
        WindowEvent::Destroyed if recovery::is_replacing(app) => return app.exit(0),
        _ => return,
    };
    let live = live_sessions(app);
    let keep_for_remote = crate::remote::is_listening(app);
    let hide = || {
        let _ = window.hide();
        tell_page(app);
    };
    let show_tray = || {
        show_tray(app, live).inspect_err(|e| {
            log::warn!("tray: cannot show the tray icon ({e}); asking instead");
        })
    };
    let replacing = recovery::is_replacing(app);
    match on_close(
        live,
        keep_for_remote,
        replacing,
        TRAY_IS_CERTAIN,
        hide,
        show_tray,
    ) {
        OnClose::Close => {}
        OnClose::Exit => {
            api.prevent_close();
            app.exit(0);
        }
        OnClose::Hide => {
            api.prevent_close();
            if keep_for_remote && live == 0 {
                notify_remote_keeps_running(app);
            }
        }
        OnClose::Minimize => {
            api.prevent_close();
            let _ = window.minimize();
            tell_page(app);
            if keep_for_remote {
                notify_remote_keeps_running(app);
            }
        }
        OnClose::Ask => {
            // Staying hidden could strand the window, and refusing could strand the operator.
            api.prevent_close();
            ask_to_quit(window, live);
        }
    }
}

fn notify_remote_keeps_running(app: &AppHandle) {
    if !app
        .state::<TrayState>()
        .remote_keep_notified
        .swap(true, Ordering::SeqCst)
    {
        use tauri_plugin_notification::NotificationExt;
        let _ = app
            .notification()
            .builder()
            .title(APP_NAME)
            .body("Vantage keeps running while Remote Control is on.")
            .show();
    }
}

/// What a close request on the main window does.
#[derive(Debug, PartialEq, Eq)]
enum OnClose {
    /// Nothing is running: let the window close.
    Close,
    /// Nothing is running, but the window may not be the last one: end the app.
    Exit,
    /// Keep the sessions running behind a tray icon, whose menu quits.
    Hide,
    /// Remote Control is on and there is no reliable tray: minimise without asking.
    Minimize,
    /// No tray icon to rely on, so nothing else quits either: ask.
    Ask,
}

/// `hide` and `show_tray` are called only where an icon would be relied on, in that order: elsewhere
/// the icon gains nothing, and on Linux making it panics, instead of failing, where no indicator
/// library is installed. Where the answer is to ask, the window may have been hidden.
fn on_close<E>(
    live: usize,
    keep_for_remote: bool,
    replacing: bool,
    tray_is_certain: bool,
    hide: impl FnOnce(),
    show_tray: impl FnOnce() -> Result<(), E>,
) -> OnClose {
    if live == 0 && !keep_for_remote {
        return if replacing {
            OnClose::Exit
        } else {
            OnClose::Close
        };
    }
    let tray_shown = tray_is_certain && {
        hide();
        show_tray().is_ok()
    };
    if may_hide(tray_shown, tray_is_certain) {
        OnClose::Hide
    } else if keep_for_remote {
        OnClose::Minimize
    } else {
        OnClose::Ask
    }
}

/// Whether the operator is being asked whether to quit.
#[derive(Default)]
struct Asking(Arc<AtomicBool>);

/// Held while the question is open. Dropping it, answered or not, allows the next.
struct Question(Arc<AtomicBool>);

impl Asking {
    #[cfg(windows)]
    fn is_open(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }

    /// `None` while a question is already open.
    fn begin(&self) -> Option<Question> {
        (!self.0.swap(true, Ordering::SeqCst)).then(|| Question(Arc::clone(&self.0)))
    }
}

impl Drop for Question {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// Whether the operator is being asked whether to quit, in a dialog of the main window's.
#[cfg(windows)]
pub fn is_asking(app: &AppHandle) -> bool {
    app.state::<TrayState>().asking.is_open()
}

fn quit_question(live_sessions: usize) -> String {
    let (sessions, them) = match live_sessions {
        1 => ("1 live session".to_owned(), "it"),
        n => (format!("{n} live sessions"), "them"),
    };
    format!("Quitting ends {sessions}. Keep {them} running to leave the window minimised.")
}

/// Ask whether to quit, ending the live sessions, or to keep them running in a minimised window.
/// The dialog is a native one, shown from here: it needs nothing from the page, which may be what
/// is broken.
fn ask_to_quit(window: &Window, live: usize) {
    let app = window.app_handle();
    // The window may have just been hidden, or the request have come from the taskbar, and a
    // minimised window can hide its dialog.
    show_main_window(app);
    let Some(question) = app.state::<TrayState>().asking.begin() else {
        return;
    };
    let answered = app.clone();
    app.dialog()
        .message(quit_question(live))
        .title(format!("Quit {APP_NAME}?"))
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            quit_label(live),
            "Keep running".to_owned(),
        ))
        .parent(window)
        .show(move |quit| {
            drop(question);
            if quit {
                // Runs the ordinary `ExitRequested` teardown, which ends the live sessions.
                answered.exit(0);
            } else if let Some(window) = main_window(&answered) {
                let _ = window.minimize();
                tell_page(&answered);
            }
        });
}

#[cfg(any(windows, test))]
fn lost_page_message(live_sessions: usize, tray_shown: bool) -> String {
    let sessions = match live_sessions {
        0 => String::new(),
        1 => " Its live session keeps running.".to_owned(),
        n => format!(" Its {n} live sessions keep running."),
    };
    let from_the_tray = if tray_shown {
        format!("choose Show {APP_NAME} from its tray icon, or ")
    } else {
        String::new()
    };
    format!(
        "The {APP_NAME} window keeps losing its page, and bringing it back has been given up.\
         {sessions} To try again, {from_the_tray}start {APP_NAME} again."
    )
}

/// The page could not be brought back. Say so in a native dialog, and see that the tray icon, which
/// tries again and quits, is there whether or not the window is.
#[cfg(windows)]
pub fn page_is_lost(app: &AppHandle) {
    let live = live_sessions(app);
    let tray_shown = show_tray(app, live)
        .inspect_err(|e| log::warn!("tray: cannot show the tray icon ({e})"))
        .is_ok();
    app.dialog()
        .message(lost_page_message(live, tray_shown))
        .title(APP_NAME)
        .kind(MessageDialogKind::Error)
        .show(|_| {});
}

/// Whether the window may stay hidden, given whether its tray icon was shown and whether this is
/// a desktop where that proves the icon can be seen.
fn may_hide(tray_shown: bool, tray_is_certain: bool) -> bool {
    tray_shown && tray_is_certain
}

/// Create the tray icon, or make the existing one visible again. An error means it is not there.
fn show_tray(app: &AppHandle, live: usize) -> tauri::Result<()> {
    let tray = match app.tray_by_id(TRAY_ID) {
        Some(tray) => {
            tray.set_visible(true)?;
            refresh(app);
            tray
        }
        None => create_tray(app, live)?,
    };
    check_registered(cfg!(windows), || tray.rect())
}

/// On Windows the taskbar may not have taken the icon: it can be absent, or have answered too late,
/// and neither creating an icon nor making it visible reports that. An icon it has not taken has no
/// place on the screen.
fn check_registered<R>(
    on_windows: bool,
    rect: impl FnOnce() -> tauri::Result<Option<R>>,
) -> tauri::Result<()> {
    if on_windows && rect()?.is_none() {
        return Err(std::io::Error::other("the taskbar does not have it").into());
    }
    Ok(())
}

fn create_tray(app: &AppHandle, live: usize) -> tauri::Result<TrayIcon> {
    let waiting = waiting(app);
    let waiting_item = MenuItem::with_id(
        app,
        WAITING_ID,
        waiting_label(waiting),
        waiting > 0,
        None::<&str>,
    )?;
    let show = MenuItem::with_id(app, SHOW_ID, format!("Show {APP_NAME}"), true, None::<&str>)?;
    let quit = MenuItem::with_id(app, QUIT_ID, quit_text(app, live), true, None::<&str>)?;
    // SESSION DAEMON: Quit leaves the sessions running; this ends them.
    let end = MenuItem::with_id(app, END_ID, "End sessions and quit", true, None::<&str>)?;
    let menu = if keeps_sessions(app) {
        Menu::with_items(app, &[&waiting_item, &show, &quit, &end])?
    } else {
        Menu::with_items(app, &[&waiting_item, &show, &quit])?
    };

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(tooltip(live, waiting))
        .menu(&menu)
        // A left click brings the window back; the menu is on the right click.
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            SHOW_ID => show_main_window(app),
            WAITING_ID => {
                show_main_window(app);
                let _ = app.emit_to(recovery::page(app), WAITING_EVENT, ());
            }
            // Runs the ordinary `ExitRequested` teardown, which ends the live sessions (those
            // the session daemon keeps, only after End sessions and quit).
            QUIT_ID => app.exit(0),
            END_ID => {
                if let Some(terminals) = app.try_state::<Arc<Terminals>>() {
                    terminals.end_sessions_at_quit();
                }
                app.exit(0)
            }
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
    let tray = builder.build(app)?;

    let state = app.state::<TrayState>();
    *state.quit_item.lock().unwrap() = Some(quit);
    *state.waiting_item.lock().unwrap() = Some(waiting_item);
    Ok(tray)
}

pub(crate) fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(&recovery::main_window(app))
}

/// Show, restore and focus the main window, and put the tray icon away.
pub fn show_main_window(app: &AppHandle) {
    recovery::wanted(app);
    if let Some(window) = main_window(app) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_visible(false);
    }
    tell_page(app);
}

/// Whether the operator can see the window: neither hidden nor minimised.
fn is_shown(visible: bool, minimized: bool) -> bool {
    visible && !minimized
}

/// Minimising and restoring the window resize it; the operator's own hiding and showing moves the
/// focus. What the app does itself tells the page where it does it.
fn may_change_what_is_shown(event: &WindowEvent) -> bool {
    matches!(event, WindowEvent::Resized(_) | WindowEvent::Focused(_))
}

/// Whether the main window is shown. Taken to be, where that cannot be told.
fn shown_now(app: &AppHandle) -> bool {
    main_window(app).map_or(true, |window| {
        is_shown(
            window.is_visible().unwrap_or(true),
            window.is_minimized().unwrap_or(false),
        )
    })
}

/// What the page was last told of the window: nothing yet, hidden, or shown.
#[derive(Default)]
struct Told(AtomicU8);

impl Told {
    /// Records that the page is told `shown`, and says whether that is news to it.
    fn news(&self, shown: bool) -> bool {
        let now = if shown { 2 } else { 1 };
        self.0.swap(now, Ordering::SeqCst) != now
    }
}

/// Whether the main window is shown, for the page's first answer; later ones are `SHOWN_EVENT`.
#[tauri::command]
pub async fn window_is_shown(app: AppHandle) -> bool {
    let shown = shown_now(&app);
    app.state::<TrayState>().told.news(shown);
    shown
}

/// Tell the page whether the main window is shown, if that has changed since it was last told.
fn tell_page(app: &AppHandle) {
    let shown = shown_now(app);
    if app.state::<TrayState>().told.news(shown) {
        let _ = app.emit_to(recovery::page(app), SHOWN_EVENT, shown);
    }
}

/// Bring the Quit label, the waiting item and the tooltip up to date. Called whenever a session
/// starts or ends, and whenever the count of those waiting changes; a no-op until the tray has been
/// created.
pub fn refresh(app: &AppHandle) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    let live = live_sessions(app);
    let waiting = waiting(app);
    // Take the items out from under the locks first. Menu and tray calls run on the main thread
    // and block the caller until they have; this is called from pty threads, and the main
    // thread takes the same locks in `show_tray`. Holding one across the call would deadlock.
    let state = app.state::<TrayState>();
    let quit = state.quit_item.lock().unwrap().clone();
    let waiting_item = state.waiting_item.lock().unwrap().clone();
    if let Some(quit) = quit {
        let _ = quit.set_text(quit_text(app, live));
    }
    if let Some(item) = waiting_item {
        let _ = item.set_text(waiting_label(waiting));
        let _ = item.set_enabled(waiting > 0);
    }
    let _ = tray.set_tooltip(Some(tooltip(live, waiting)));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_window_is_shown_only_when_neither_hidden_nor_minimised() {
        assert!(is_shown(true, false));
        assert!(!is_shown(false, false));
        assert!(!is_shown(true, true));
        assert!(!is_shown(false, true));
    }

    #[test]
    fn the_page_is_told_only_what_is_news_to_it() {
        let told = Told::default();
        assert!(told.news(true));
        assert!(!told.news(true));
        assert!(told.news(false));
        assert!(!told.news(false));
        assert!(told.news(true));
        assert!(Told::default().news(false));
    }

    #[test]
    fn minimising_restoring_and_the_focus_may_change_what_is_shown() {
        let resized = WindowEvent::Resized(tauri::PhysicalSize::new(0, 0));
        assert!(may_change_what_is_shown(&resized));
        assert!(may_change_what_is_shown(&WindowEvent::Focused(false)));
        assert!(may_change_what_is_shown(&WindowEvent::Focused(true)));
        let moved = WindowEvent::Moved(tauri::PhysicalPosition::new(0, 0));
        assert!(!may_change_what_is_shown(&moved));
    }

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
    fn closing_with_live_sessions_hides_behind_an_icon_or_asks() {
        // Nothing to keep alive: the window closes and the app exits, and no icon is made.
        let no_tray = || -> Result<(), ()> { panic!("the tray must not be touched") };
        let no_hide = || panic!("the window must not be hidden");
        assert_eq!(
            on_close(0, false, false, true, no_hide, no_tray),
            OnClose::Close
        );
        assert_eq!(
            on_close(0, false, false, false, no_hide, no_tray),
            OnClose::Close
        );
        // The operator can always get back, and quit, from the icon's menu.
        assert_eq!(
            on_close(2, false, false, true, || {}, || Ok::<(), ()>(())),
            OnClose::Hide
        );
        // No icon: the close button is the only way to quit, so it offers to.
        assert_eq!(
            on_close(2, false, false, true, || {}, || Err(())),
            OnClose::Ask
        );
        // Where an icon proves nothing none is made: on Linux, making one without an indicator
        // library panics, and takes every session with it.
        assert_eq!(
            on_close(2, false, false, false, no_hide, no_tray),
            OnClose::Ask
        );
    }

    #[test]
    fn closing_with_remote_control_on_hides_or_minimises_even_with_nothing_busy() {
        let no_tray = || -> Result<(), ()> { panic!("the tray must not be touched") };
        let no_hide = || panic!("the window must not be hidden");
        // With tray: hides even when live == 0.
        assert_eq!(
            on_close(0, true, false, true, || {}, || Ok::<(), ()>(())),
            OnClose::Hide
        );
        // Without tray (Linux) or when tray fails: minimises without asking.
        assert_eq!(
            on_close(0, true, false, false, no_hide, no_tray),
            OnClose::Minimize
        );
        assert_eq!(
            on_close(0, true, false, true, || {}, || Err(())),
            OnClose::Minimize
        );
        assert_eq!(
            quit_label_with_remote("Quit".into(), true),
            "Quit (stops Remote Control)"
        );
        assert_eq!(
            quit_label_with_remote("Quit (ends 2 live sessions)".into(), true),
            "Quit (ends 2 live sessions, stops Remote Control)"
        );
        assert_eq!(quit_label_with_remote("Quit".into(), false), "Quit");
    }

    #[test]
    fn closing_while_the_page_is_being_brought_back_still_hides_or_exits() {
        let no_tray = || -> Result<(), ()> { panic!("the tray must not be touched") };
        let no_hide = || panic!("the window must not be hidden");
        // The window that is to replace it would keep the app running.
        assert_eq!(
            on_close(0, false, true, true, no_hide, no_tray),
            OnClose::Exit
        );
        assert_eq!(
            on_close(2, false, true, true, || {}, || Ok::<(), ()>(())),
            OnClose::Hide
        );
        assert_eq!(
            on_close(2, false, true, true, || {}, || Err(())),
            OnClose::Ask
        );
    }

    #[test]
    fn the_window_is_hidden_before_the_taskbar_is_waited_for() {
        let hidden = std::cell::Cell::new(false);
        let show_tray = || {
            assert!(
                hidden.get(),
                "still showing while the taskbar is waited for"
            );
            Ok::<(), ()>(())
        };
        assert_eq!(
            on_close(1, false, false, true, || hidden.set(true), show_tray),
            OnClose::Hide
        );
        assert!(hidden.get());
    }

    #[test]
    fn an_icon_the_windows_taskbar_does_not_have_is_an_error() {
        assert!(check_registered(true, || Ok(Some(()))).is_ok());
        assert!(check_registered(true, || Ok(None::<()>)).is_err());
        let failed = || Err::<Option<()>, _>(tauri::Error::WindowNotFound);
        assert!(check_registered(true, failed).is_err());
        // Nowhere else does the place say whether the icon is there.
        let not_asked = || -> tauri::Result<Option<()>> { panic!("asked") };
        assert!(check_registered(false, not_asked).is_ok());
    }

    #[test]
    fn one_question_is_asked_at_a_time_and_it_can_always_be_asked_again() {
        let asking = Asking::default();
        let question = asking.begin().expect("nothing is being asked");
        assert!(asking.begin().is_none(), "one at a time");
        drop(question);
        // Answered, or dropped without ever having been shown: either way, not stuck.
        let question = asking.begin().expect("answered");
        std::thread::spawn(move || drop(question)).join().unwrap();
        assert!(asking.begin().is_some());
    }

    #[test]
    fn the_question_says_what_quitting_costs() {
        assert_eq!(
            quit_question(1),
            "Quitting ends 1 live session. Keep it running to leave the window minimised."
        );
        assert_eq!(
            quit_question(3),
            "Quitting ends 3 live sessions. Keep them running to leave the window minimised."
        );
    }

    #[test]
    fn a_lost_page_is_said_to_cost_no_session_and_how_to_get_it_back() {
        assert_eq!(
            lost_page_message(0, true),
            "The Vantage window keeps losing its page, and bringing it back has been given \
             up. To try again, choose Show Vantage from its tray icon, or start Vantage \
             again."
        );
        assert!(lost_page_message(1, true).contains(" Its live session keeps running. To try"));
        let untrayed = lost_page_message(3, false);
        assert!(untrayed.ends_with(
            "given up. Its 3 live sessions keep running. To try again, start Vantage again."
        ));
    }

    #[test]
    fn the_tooltip_names_the_app_and_its_live_sessions() {
        assert_eq!(tooltip(0, 0), "Vantage");
        assert_eq!(tooltip(1, 0), "Vantage — 1 live session");
        assert_eq!(tooltip(3, 0), "Vantage — 3 live sessions");
    }

    #[test]
    fn the_tooltip_says_how_many_are_waiting_for_you() {
        assert_eq!(tooltip(1, 1), "Vantage — 1 live session, 1 waiting");
        assert_eq!(tooltip(3, 2), "Vantage — 3 live sessions, 2 waiting");
        // Waiting in another window, with nothing running here.
        assert_eq!(tooltip(0, 2), "Vantage — 2 waiting");
    }

    #[test]
    fn the_waiting_item_says_how_many_are_waiting_for_you() {
        assert_eq!(waiting_label(0), "Nothing waiting for you");
        assert_eq!(waiting_label(1), "1 waiting for you");
        assert_eq!(waiting_label(4), "4 waiting for you");
    }
}
