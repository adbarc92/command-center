//! WebView2's side of it. One thread owns the policy: whatever happens is sent to it, and it alone
//! acts. It must not be the main thread, which makes the windows it waits for.

use std::cell::RefCell;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::webview::PlatformWebview;
use tauri::{AppHandle, Manager, WebviewWindow, WebviewWindowBuilder};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2Controller, COREWEBVIEW2_PROCESS_FAILED_KIND,
    COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
};
use webview2_com::{CreateCoreWebView2ControllerCompletedHandler, ProcessFailedEventHandler};
use windows_sys::Win32::Foundation::{HWND, RECT};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetWindowLongPtrW, GetWindowPlacement, GetWindowRect, IsIconic, IsZoomed,
    SetWindowLongPtrW, SetWindowPlacement, SetWindowPos, GWL_STYLE, HWND_MESSAGE, SWP_FRAMECHANGED,
    SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SW_HIDE, WINDOWPLACEMENT,
    WPF_RESTORETOMAXIMIZED, WS_MAXIMIZE,
};

use super::policy::{Action, Event, Policy};
use super::FIRST_WINDOW;

/// How long the main thread may take to say whether the web view is usable.
const PROBE_LIMIT: Duration = Duration::from_secs(2);
/// How often to look whether the quit question, which belongs to the window, has been answered.
const QUESTION_POLL: Duration = Duration::from_millis(300);

/// Tauri-managed.
struct Recovery {
    labels: Mutex<Labels>,
    keeper: Sender<Message>,
}

struct Labels {
    /// The window the operator has.
    window: String,
    /// The newest page: the window's, or the one that is being made to replace it.
    page: String,
    stopped: bool,
}

enum Message {
    /// About the page of that label.
    Page(String, Event),
    /// There is a browser for the page of that label, or there is no telling.
    Browser(String),
    Wanted,
    Stop,
}

/// The label of the window the operator has.
pub fn main_window(app: &AppHandle) -> String {
    match app.try_state::<Recovery>() {
        Some(recovery) => recovery.labels.lock().unwrap().window.clone(),
        None => FIRST_WINDOW.to_owned(),
    }
}

/// The label of the page the terminals' events are for.
pub fn page(app: &AppHandle) -> String {
    match app.try_state::<Recovery>() {
        Some(recovery) => recovery.labels.lock().unwrap().page.clone(),
        None => FIRST_WINDOW.to_owned(),
    }
}

/// Whether there may be another window, not shown yet, which would keep the app running after the
/// main one has closed.
pub fn is_replacing(app: &AppHandle) -> bool {
    app.try_state::<Recovery>().is_some_and(|recovery| {
        let labels = recovery.labels.lock().unwrap();
        labels.window != labels.page
    })
}

/// Watch the main window's web view. Called once, when that window is there.
pub fn start(app: &AppHandle) {
    let (keeper, messages) = mpsc::channel();
    app.manage(Recovery {
        labels: Mutex::new(Labels {
            window: FIRST_WINDOW.to_owned(),
            page: FIRST_WINDOW.to_owned(),
            stopped: false,
        }),
        keeper: keeper.clone(),
    });
    if let Some(window) = app.get_webview_window(FIRST_WINDOW) {
        let keeper = keeper.clone();
        let _ = window.with_webview(move |view| {
            if let Err(e) = watch(&view, FIRST_WINDOW, &keeper) {
                log::warn!("recovery: cannot watch the web view: {e}");
            }
        });
    }
    let keeper = Keeper {
        app: app.clone(),
        keeper,
        policy: Policy::new(),
        page: FIRST_WINDOW.to_owned(),
        made: 1,
    };
    let spawned = std::thread::Builder::new()
        .name("page-recovery".to_owned())
        .spawn(move || keeper.run(&messages));
    if let Err(e) = spawned {
        log::warn!("recovery: {e}");
    }
}

/// A page has loaded in the window of that label.
pub fn loaded(app: &AppHandle, label: &str) {
    send(app, Message::Page(label.to_owned(), Event::Loaded));
}

/// The operator has asked for the main window: see to it that there is something in it.
pub fn wanted(app: &AppHandle) {
    send(app, Message::Wanted);
}

/// The app is about to exit: make no more windows.
pub fn stop(app: &AppHandle) {
    if let Some(recovery) = app.try_state::<Recovery>() {
        recovery.labels.lock().unwrap().stopped = true;
    }
    send(app, Message::Stop);
}

fn send(app: &AppHandle, message: Message) {
    if let Some(recovery) = app.try_state::<Recovery>() {
        let _ = recovery.keeper.send(message);
    }
}

/// What the end of one of WebView2's processes means for the page. Those that are not named here
/// WebView2 starts again by itself, or the page does without.
fn event_for(kind: COREWEBVIEW2_PROCESS_FAILED_KIND) -> Option<Event> {
    match kind {
        COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => Some(Event::ViewLost),
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => Some(Event::PageEnded),
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE => Some(Event::PageStuck),
        _ => None,
    }
}

/// Have the web view report its processes' failures, as those of the page of that label. On the main
/// thread, as everything about a web view is. The report only sends a message: WebView2 is still
/// busy with the failure when it makes it.
fn watch(
    view: &PlatformWebview,
    label: &str,
    keeper: &Sender<Message>,
) -> Result<(), webview2_com::Error> {
    let label = label.to_owned();
    let keeper = keeper.clone();
    let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND(-1);
        if let Some(args) = args {
            unsafe { args.ProcessFailedKind(&mut kind)? };
        }
        if let Some(event) = event_for(kind) {
            let _ = keeper.send(Message::Page(label.clone(), event));
        }
        Ok(())
    }));
    // Never removed: it lives as long as the web view does.
    let mut token = 0;
    unsafe {
        let view = view.controller().CoreWebView2()?;
        view.add_ProcessFailed(&handler, &mut token)?;
    }
    Ok(())
}

/// Tells the keeper that there is no web view to make a page in, unless there has been one.
struct Making {
    label: String,
    keeper: Sender<Message>,
    made: bool,
}

impl Making {
    fn end(mut self, made: bool) {
        self.made = made;
    }
}

impl Drop for Making {
    fn drop(&mut self) {
        if !self.made {
            let label = std::mem::take(&mut self.label);
            let _ = self.keeper.send(Message::Page(label, Event::ViewLost));
        }
    }
}

struct Keeper {
    app: AppHandle,
    keeper: Sender<Message>,
    policy: Policy,
    /// The label of the newest page.
    page: String,
    /// How many labels have been used.
    made: usize,
}

impl Keeper {
    fn run(mut self, messages: &Receiver<Message>) {
        loop {
            let message = match self.policy.deadline() {
                Some(at) => messages.recv_timeout(at.saturating_duration_since(Instant::now())),
                None => messages.recv().map_err(|_| RecvTimeoutError::Disconnected),
            };
            let action = match message {
                Ok(Message::Page(label, event)) if label == self.page => {
                    if event != Event::Loaded {
                        log::warn!("recovery: {event:?} ({label})");
                    }
                    self.policy.on_event(event, Instant::now())
                }
                Ok(Message::Browser(label)) if label == self.page => {
                    self.make_window();
                    None
                }
                // It has been replaced.
                Ok(Message::Page(..) | Message::Browser(_)) => None,
                Ok(Message::Wanted) => {
                    let lost = self.is_lost();
                    self.policy.on_event(Event::Wanted { lost }, Instant::now())
                }
                Ok(Message::Stop) | Err(RecvTimeoutError::Disconnected) => return,
                Err(RecvTimeoutError::Timeout) => self.policy.on_time(Instant::now()),
            };
            match action {
                Some(Action::Reload) => self.reload(),
                Some(Action::Recreate) => self.recreate(),
                Some(Action::GiveUp) => {
                    let app = self.app.clone();
                    let _ = self
                        .app
                        .run_on_main_thread(move || crate::tray::page_is_lost(&app));
                }
                None => {}
            }
        }
    }

    fn is_lost(&self) -> bool {
        let Some(window) = self.app.get_webview_window(&self.page) else {
            return true;
        };
        let (answer, answered) = mpsc::channel();
        let _ = window.with_webview(move |view| {
            let mut browser = 0;
            let view = unsafe { view.controller().CoreWebView2() };
            let usable = view.and_then(|view| unsafe { view.BrowserProcessId(&mut browser) });
            let _ = answer.send(usable.is_err());
        });
        match answered.recv_timeout(PROBE_LIMIT) {
            Ok(lost) => lost,
            // Never asked: there is no web view. Or not yet: the main thread is busy.
            Err(e) => e == RecvTimeoutError::Disconnected,
        }
    }

    fn reload(&self) {
        let making = self.making();
        if let Some(window) = self.app.get_webview_window(&self.page) {
            let _ = window.with_webview(move |view| {
                let view = unsafe { view.controller().CoreWebView2() };
                making.end(view.and_then(|view| unsafe { view.Reload() }).is_ok());
            });
        }
    }

    fn making(&self) -> Making {
        Making {
            label: self.page.clone(),
            keeper: self.keeper.clone(),
            made: false,
        }
    }

    /// Have a browser started, for a window with a new web view. Making that would start one too, but
    /// the main thread would wait for it, which can take long, and nothing could be closed meanwhile.
    fn recreate(&mut self) {
        self.made += 1;
        self.page = format!("{FIRST_WINDOW}-{}", self.made);
        let old = {
            let recovery = self.app.state::<Recovery>();
            let mut labels = recovery.labels.lock().unwrap();
            if labels.stopped {
                return;
            }
            // From here on: the new page may attach to its terminals before its window is shown.
            labels.page.clone_from(&self.page);
            labels.window.clone()
        };
        let (label, keeper) = (self.page.clone(), self.keeper.clone());
        if let Some(old) = self.app.get_webview_window(&old) {
            let window = old.clone();
            let _ = old.with_webview(move |view| start_browser(&window, &view, label, keeper));
        }
    }

    /// Make a window with a web view, and put it in the place of the one there is.
    fn make_window(&self) {
        let making = self.making();
        let Some(mut config) = self.app.config().app.windows.first().cloned() else {
            return;
        };
        config.label.clone_from(&self.page);
        config.visible = false;
        config.focus = false;
        let window = WebviewWindowBuilder::from_config(&self.app, &config).and_then(|b| b.build());
        let window = match window {
            Ok(window) => window,
            Err(e) => {
                log::warn!("recovery: {e}");
                return;
            }
        };
        // It has only been asked for. If it cannot be made, this is dropped without having run.
        let new = window.clone();
        let _ = window.with_webview(move |view| {
            let watched = watch(&view, &making.label, &making.keeper).is_ok();
            making.end(watched);
            keep_browser(None);
            if watched {
                take_over(&new);
            } else {
                let _ = new.destroy();
            }
        });
    }
}

thread_local! {
    /// The main thread's: a web view that is never shown, which keeps a browser running for the new
    /// window's.
    static BROWSER: RefCell<Option<ICoreWebView2Controller>> = const { RefCell::new(None) };
}

fn keep_browser(browser: Option<ICoreWebView2Controller>) {
    if let Some(old) = BROWSER.replace(browser) {
        let _ = unsafe { old.Close() };
    }
}

/// Start a browser as the old web view's was started, so that the new one, which must be started the
/// same way, finds it. Does not wait for it: says when there is one. If it cannot be started, making
/// the new web view will say so.
fn start_browser(
    old: &WebviewWindow,
    old_view: &PlatformWebview,
    label: String,
    keeper: Sender<Message>,
) {
    let app = old.app_handle().clone();
    let (made_for, made) = (label.clone(), keeper.clone());
    let handler =
        CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |result, browser| {
            let browser = result.ok().and(browser);
            if is_replacing(&app) {
                keep_browser(browser);
            } else if let Some(late) = browser {
                let _ = unsafe { late.Close() };
            }
            let _ = made.send(Message::Browser(made_for));
            Ok(())
        }));
    let asked = old.hwnd().is_ok_and(|mut nowhere| {
        nowhere.0 = HWND_MESSAGE;
        let environment = old_view.environment();
        unsafe { environment.CreateCoreWebView2Controller(nowhere, &handler) }.is_ok()
    });
    if !asked {
        let _ = keeper.send(Message::Browser(label));
    }
}

/// Put the new window in the place of the main one, and make it the main one; or away, if it is no
/// longer wanted. On the main thread, where also the quit question is asked.
fn take_over(new: &WebviewWindow) {
    let app = new.app_handle();
    let recovery = app.state::<Recovery>();
    let mut labels = recovery.labels.lock().unwrap();
    if labels.stopped || labels.page != new.label() {
        drop(labels);
        let _ = new.destroy();
        return;
    }
    if new.hwnd().is_err() {
        // It has gone. The old one must not go too: that would end the app.
        drop(labels);
        let lost = Message::Page(new.label().to_owned(), Event::ViewLost);
        let _ = recovery.keeper.send(lost);
        return;
    }
    let old = app.get_webview_window(&labels.window);
    if crate::tray::is_asking(app) {
        drop(labels);
        // The question is asked over the old window, and would go with it. The page need not wait,
        // but must have its size.
        if let Some(Err(e)) = old.map(|old| copy_place(&old, new)) {
            log::warn!("recovery: {e}");
        }
        let new = new.clone();
        std::thread::spawn(move || {
            while crate::tray::is_asking(new.app_handle()) {
                std::thread::sleep(QUESTION_POLL);
            }
            let app = new.app_handle().clone();
            let _ = app.run_on_main_thread(move || take_over(&new));
        });
        return;
    }
    new.label().clone_into(&mut labels.window);
    drop(labels);
    let Some(old) = old else {
        return;
    };
    if let Err(e) = move_into_place(&old, new) {
        // Somewhere is better than nowhere.
        log::warn!("recovery: {e}");
        let _ = new.show();
    }
    let _ = old.destroy();
}

fn move_into_place(old: &WebviewWindow, new: &WebviewWindow) -> tauri::Result<()> {
    let (old_hwnd, new_hwnd): (HWND, HWND) = (old.hwnd()?.0, new.hwnd()?.0);
    let was_visible = old.is_visible()?;
    let was_foreground = unsafe { GetForegroundWindow() } == old_hwnd;
    let was_minimised = unsafe { IsIconic(old_hwnd) } != 0;
    copy_place(old, new)?;
    if was_visible {
        // Not activated: the operator may be at work elsewhere.
        new.show()?;
        if was_minimised {
            new.minimize()?;
        }
        unsafe {
            let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
            SetWindowPos(new_hwnd, old_hwnd, 0, 0, 0, 0, flags);
        }
        if was_foreground {
            new.set_focus()?;
        }
    }
    Ok(())
}

/// Give a hidden window the place and size of another, and what it is to be restored to.
fn copy_place(from: &WebviewWindow, to: &WebviewWindow) -> tauri::Result<()> {
    let new = to;
    let (from, to): (HWND, HWND) = (from.hwnd()?.0, to.hwnd()?.0);
    let mut place = WINDOWPLACEMENT {
        length: std::mem::size_of::<WINDOWPLACEMENT>() as u32,
        ..Default::default()
    };
    unsafe {
        if GetWindowPlacement(from, &mut place) == 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        place.showCmd = SW_HIDE as u32;
        // Once more, because the first may have moved it to a screen of another scale, and have had
        // its size scaled with it.
        SetWindowPlacement(to, &place);
        SetWindowPlacement(to, &place);
        // A hidden window cannot be maximised without showing it: say that it is, and give it the
        // size that it then has.
        let mut rect = RECT::default();
        let maximised = if IsIconic(from) != 0 {
            place.flags & WPF_RESTORETOMAXIMIZED != 0
                && maximised_rect(new)
                    .map(|maximised| rect = maximised)
                    .is_ok()
        } else {
            IsZoomed(from) != 0 && GetWindowRect(from, &mut rect) != 0
        };
        if maximised {
            let style = GetWindowLongPtrW(to, GWL_STYLE);
            SetWindowLongPtrW(to, GWL_STYLE, style | WS_MAXIMIZE as isize);
            SetWindowPos(
                to,
                std::ptr::null_mut(),
                rect.left,
                rect.top,
                rect.right - rect.left,
                rect.bottom - rect.top,
                SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
    }
    Ok(())
}

/// Where a window is when it is maximised: its borders are off the screen.
fn maximised_rect(window: &WebviewWindow) -> tauri::Result<RECT> {
    let monitor = window.current_monitor()?;
    let area = monitor.ok_or(tauri::Error::WindowNotFound)?;
    let area = area.work_area();
    let border = window.outer_size()?.width - window.inner_size()?.width;
    let border = border as i32 / 2;
    Ok(RECT {
        left: area.position.x - border,
        top: area.position.y - border,
        right: area.position.x + area.size.width as i32 + border,
        bottom: area.position.y + area.size.height as i32 + border,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_UTILITY_PROCESS_EXITED,
    };

    #[test]
    fn only_the_processes_the_page_cannot_do_without_count() {
        for (kind, event) in [
            (
                COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
                Some(Event::ViewLost),
            ),
            (
                COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
                Some(Event::PageEnded),
            ),
            (
                COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
                Some(Event::PageStuck),
            ),
            (
                COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED,
                None,
            ),
            (COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED, None),
            (
                COREWEBVIEW2_PROCESS_FAILED_KIND_UTILITY_PROCESS_EXITED,
                None,
            ),
        ] {
            assert_eq!(event_for(kind), event, "{kind:?}");
        }
    }

    #[test]
    fn a_web_view_that_is_never_made_is_reported_once() {
        let (keeper, messages) = mpsc::channel();
        let making = || Making {
            label: "main-2".to_owned(),
            keeper: keeper.clone(),
            made: false,
        };
        making().end(true);
        assert!(messages.try_recv().is_err());
        for never in [drop, |making: Making| making.end(false)] {
            never(making());
            assert!(matches!(
                messages.try_recv(),
                Ok(Message::Page(label, Event::ViewLost)) if label == "main-2"
            ));
            assert!(messages.try_recv().is_err());
        }
    }
}
