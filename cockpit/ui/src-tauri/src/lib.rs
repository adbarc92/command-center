use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::Manager;

/// Gate-5 shutdown re-entrancy guard (smoke item 1.9b).
///
/// `AppHandle::exit` re-emits `RunEvent::ExitRequested`. If the handler calls
/// `api.prevent_exit()` unconditionally, the exit it requests re-enters the handler, which
/// prevents it again — so the process never exits and spins the event loop at ~100% of one
/// core with no window. Measured in Smoke run 2: 309 s of CPU burned after a graceful close.
///
/// The FIRST exit request must be prevented, so teardown gets to run. Every later one must be
/// allowed through.
#[derive(Default)]
pub struct ShutdownGuard(AtomicBool);

impl ShutdownGuard {
    /// True exactly once — for the first exit request only.
    pub fn should_prevent_exit(&self) -> bool {
        !self.0.swap(true, Ordering::SeqCst)
    }
}

/// One guard per process; there is exactly one `run()` per process.
static SHUTDOWN_GUARD: ShutdownGuard = ShutdownGuard(AtomicBool::new(false));

// SESSION ORGANIZER: the contract in `src/lib/sessions/types.ts`.
//  - `sessions`: every coding-agent session on the machine, read from the agents' transcripts.
//  - `agents`: the agents a session started, read from the files beside its transcript.
//  - `pty`: the terminals those agents run in.
//  - `config`: persisted app config (`config_get` / `config_set`) and the folder picker.
//  - `tray`: closing the window hides it behind a tray icon while sessions are live.
//  - `changes`: what git says has changed in a session's folder since the last commit.
//  - `recovery`: bringing the main window's page back after the web view's processes have died.
mod agent_host;
mod agents;
mod changes;
mod config;
// Opening a file named in a terminal or a conversation in the operator's editor.
mod editor;
// Opening web and mail links from transcripts in the operator's own browser.
mod external;
// Feeds written by programs outside Vantage, shown in the sidebar (O5).
mod external_sources;
// A repository's work graph, docs/work-graph.json, read for the graph pane.
mod graph;
// Handoff briefs in the known folders that are ready to be picked up.
mod handoffs;
// Which sessions are running right now, read from the agents' own per-process records.
mod live;
// What a session used, in tokens per model, read from its saved transcripts (the metrics view).
mod metrics;
mod pty;
// Whether reading a path could connect to another computer.
mod reach;
mod recovery;
// Remote Control (R1): the endpoint a paired phone signs in to over the private network.
mod remote;
mod sessions;
mod tray;

/// CHAT VIEW: the agent helper, for `examples/job_probe.rs`, which starts it outside the app to
/// check that a hard kill ends everything under it.
#[doc(hidden)]
pub use agent_host::{find_node, helper_dir, protocol, AgentHost, HelperEvent, HelperProcess};

/// `Exit` is the last event there is, and not every way out passes through `ExitRequested` (macOS
/// ending the app does not): end whatever is still running. After the teardown below has run,
/// that is nothing.
fn end_sessions_on_exit(host: &pty::PtyHost, event: &tauri::RunEvent) {
    if matches!(event, tauri::RunEvent::Exit) {
        host.kill_all();
    }
}

/// CHAT VIEW: the same for the chats. There is no time left to wait for the helper; ending its
/// job ends everything in it.
fn end_chats_on_exit(app: &tauri::AppHandle, event: &tauri::RunEvent) {
    if matches!(event, tauri::RunEvent::Exit) {
        if let Some(chats) = app.try_state::<Arc<agent_host::Channels>>() {
            chats.shutdown(std::time::Duration::ZERO);
        }
    }
}

#[cfg(desktop)]
fn single_instance_can_start() -> bool {
    if !cfg!(target_os = "linux") {
        return true;
    }
    let address = std::env::var("DBUS_SESSION_BUS_ADDRESS").ok();
    session_bus_is_sound(address.as_deref())
}

/// On Linux the single-instance plugin talks over the session bus, and panics at start where the
/// bus's address does not parse (some launchers set `disabled:` to turn the bus off). Only the
/// ordinary form is let through; with any other, the app runs as it did without the plugin. A bus
/// that merely cannot be reached is no trouble.
#[cfg(desktop)]
fn session_bus_is_sound(address: Option<&str>) -> bool {
    let Some(address) = address else {
        return true;
    };
    let mut options = address.split(',');
    let socket = options.next().unwrap_or_default();
    let is_socket = ["unix:path=", "unix:abstract="]
        .iter()
        .any(|kind| socket.len() > kind.len() && socket.starts_with(kind));
    let is_guid = |option: &str| {
        option
            .strip_prefix("guid=")
            .is_some_and(|guid| guid.len() == 32 && guid.bytes().all(|b| b.is_ascii_hexdigit()))
    };
    is_socket && options.all(is_guid)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    // A second launch shows the window of the running app and exits. Two would overwrite each
    // other's config and could resume one session twice. Registered first, so that the second
    // process ends before it has started anything else.
    #[cfg(desktop)]
    let builder = if single_instance_can_start() {
        builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            tray::show_main_window(app);
        }))
    } else {
        builder
    };
    builder
        // SESSION ORGANIZER: the native folder picker behind `pick_folder`.
        .plugin(tauri_plugin_dialog::init())
        // SESSION ORGANIZER: an OS notification when a session starts waiting for the operator.
        .plugin(tauri_plugin_notification::init())
        // SESSION ORGANIZER: the session index (with its summary cache), the pty host, the
        // config writer lock and the tray's menu handle. `Arc` where a command hands the state
        // to the blocking pool.
        .manage(Arc::new(sessions::SessionIndex::default()))
        .manage(Arc::new(pty::PtyHost::default()))
        .manage(Arc::new(handoffs::HandoffIndex::default()))
        .manage(config::ConfigStore::default())
        .manage(external_sources::ExternalSources::default())
        .manage(tray::TrayState::default())
        .manage(remote::RemoteControl::default())
        // SESSION ORGANIZER: closing the main window while sessions are live hides it behind a
        // tray icon instead of ending them.
        .on_window_event(tray::on_window_event)
        .on_page_load(|webview, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                recovery::loaded(webview.app_handle(), webview.label());
            }
        })
        .invoke_handler(tauri::generate_handler![
            // SESSION ORGANIZER (contract: src/lib/sessions/types.ts).
            sessions::sessions_scan,
            sessions::session_transcript,
            sessions::session_agents,
            sessions::session_metrics,
            live::sessions_live,
            handoffs::handoffs_scan,
            handoffs::handoff_read,
            graph::work_graph_read,
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            pty::pty_forget,
            pty::pty_list,
            pty::pty_snapshot,
            config::config_get,
            config::config_set,
            config::pick_folder,
            external::open_external,
            external_sources::external_sources_list,
            external_sources::external_source_add,
            external_sources::external_source_set,
            external_sources::external_source_remove,
            external_sources::external_sources_read,
            changes::git_changes,
            changes::git_diff,
            tray::tray_set_waiting,
            editor::open_in_editor,
            // CHAT VIEW (contract: the chat view's wire contract; events on `chat://event`).
            agent_host::commands::chat_open,
            agent_host::commands::chat_send,
            agent_host::commands::chat_interrupt,
            agent_host::commands::chat_set_mode,
            agent_host::commands::chat_set_model,
            agent_host::commands::chat_answer,
            agent_host::commands::chat_query,
            agent_host::commands::chat_close,
            agent_host::commands::chat_attach,
            agent_host::commands::chats_list,
            // REMOTE CONTROL (R1): the switch, pairing and paired devices, desk only.
            remote::remote_status,
            remote::remote_turn_on,
            remote::remote_turn_off,
            remote::remote_pair_start,
            remote::remote_pair_cancel,
            remote::remote_device_revoke,
        ])
        .setup(|app| {
            // LANE-P → HOST: activate the updater runtime. Lane B already wired
            // the `plugins.updater` *config* (endpoints + pubkey) in
            // tauri.conf.json; registering the plugin is what makes the app
            // actually able to check for / install updates at runtime. Desktop
            // only (no updater on mobile). Additive — the proven shutdown path
            // and the rest of the wiring are untouched.
            #[cfg(desktop)]
            app.handle()
                .plugin(tauri_plugin_updater::Builder::new().build())?;

            recovery::start(app.handle());

            // CHAT VIEW: the chats' state. It starts nothing: the helper starts with the first
            // chat that opens.
            app.manage(agent_host::commands::manage(app.handle()));

            // REMOTE CONTROL: listen again if the operator left it on.
            remote::start_if_on(app.handle());

            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            end_sessions_on_exit(&app_handle.state::<Arc<pty::PtyHost>>(), &event);
            end_chats_on_exit(app_handle, &event);
            // The Dock icon of an app whose window is hidden.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                tray::show_main_window(app_handle);
            }
            if let tauri::RunEvent::ExitRequested { api, .. } = event {
                // `app_handle.exit(0)` below re-emits `ExitRequested`. Preventing that
                // re-entry too would call this handler forever: the process never exits and
                // spins the event loop at ~100% of a core with no window (Gate-5 item 1.9b,
                // measured at 309 s of CPU in Smoke run 2). Let every later request through.
                if !SHUTDOWN_GUARD.should_prevent_exit() {
                    return;
                }
                api.prevent_exit();
                recovery::stop(app_handle);
                // REMOTE CONTROL: Quit stops the endpoint, first, so no phone acts during teardown.
                remote::stop_at_quit(app_handle);
                // CHAT VIEW: the chat helper is told to close its chats and given up to
                // `QUIT_GRACE` to exit, alongside the terminals' teardown rather than after it.
                // Then its job ends whatever is left.
                let chats = app_handle
                    .try_state::<Arc<agent_host::Channels>>()
                    .map(|chats| Arc::clone(chats.inner()));
                let chats_ending = chats.map(|chats| {
                    std::thread::spawn(move || chats.shutdown(agent_host::commands::QUIT_GRACE))
                });
                // End every live terminal's process tree, so no agent CLI outlives the app.
                // Bounded: about a second.
                app_handle.state::<Arc<pty::PtyHost>>().kill_all();
                if let Some(ending) = chats_ending {
                    let _ = ending.join();
                }
                app_handle.exit(0);
                // LANE-P note — the cosmetic "failed to send message to the
                // webview" line on clean exit is upstream/benign, not ours:
                //   - it is the Display of `Error::FailedToSendMessage`
                //     (tauri-runtime/src/lib.rs), logged via `log::error!("{e}")`
                //     INSIDE wry (tauri-runtime-wry), when a final in-flight
                //     message reaches a webview whose event loop is already
                //     closing — i.e. strictly AFTER this handler ended the
                //     terminals above, so the shutdown path is unaffected.
                //   - it only surfaces in DEV: the log plugin is registered
                //     under `cfg!(debug_assertions)` only, so release bundles
                //     have no logger installed and the line never reaches users.
                //   - it is deliberately NOT suppressed: tauri-plugin-log's
                //     `.filter` keys on `log::Metadata` (target + level only, no
                //     message body), so dropping it would mean muting the entire
                //     `tauri_runtime_wry` error target and hiding real runtime
                //     errors. Not worth weakening observability for a dev-only
                //     cosmetic line.
            }
        });
}

#[cfg(test)]
mod shutdown_guard_tests {
    use super::ShutdownGuard;

    /// Pins Gate-5 item 1.9b. `AppHandle::exit` re-emits `ExitRequested`; if that re-entry is
    /// prevented too, the handler calls itself forever and the process spins instead of
    /// exiting. Delete the `swap` in `should_prevent_exit` and this goes red.
    #[test]
    fn only_the_first_exit_request_is_prevented() {
        let guard = ShutdownGuard::default();

        assert!(
            guard.should_prevent_exit(),
            "the first ExitRequested must be prevented so teardown can run"
        );
        assert!(
            !guard.should_prevent_exit(),
            "the exit(0) re-entry must NOT be prevented, or the app never exits"
        );
        assert!(
            !guard.should_prevent_exit(),
            "every later exit request must also be allowed through"
        );
    }
}

#[cfg(test)]
mod single_instance_tests {
    use super::session_bus_is_sound;

    /// This file's code, without its tests and its comments.
    fn code() -> String {
        let source = include_str!("lib.rs");
        let end = source.find("#[cfg(test)]").expect("the tests are last");
        source[..end]
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// A second launch must end before it has made, read or overwritten anything, and the plugins
    /// are started in the order they were registered, ahead of every window.
    #[test]
    fn the_single_instance_plugin_is_registered_first() {
        let code = code();
        let first = code.find("tauri_plugin_single_instance::init(");
        let first = first.expect("registered");
        for later in [
            ".plugin(tauri_plugin_dialog",
            ".plugin(tauri_plugin_updater",
            ".setup(",
        ] {
            let later = code.find(later).unwrap_or(usize::MAX);
            assert!(first < later, "{later}");
        }
        let callback = &code[first..];
        let callback = &callback[..callback.find("}").unwrap()];
        assert!(callback.contains("tray::show_main_window("), "{callback}");
    }

    /// Clicking the Dock icon is how macOS asks for the window back. `RunEvent::Reopen` exists on
    /// no other system, so nothing but macOS can compile the arm, let alone run it.
    #[test]
    fn reopening_on_macos_shows_the_window() {
        let code = code();
        let reopen = &code[code.find("RunEvent::Reopen").expect("handled")..];
        let arm: String = reopen.lines().take(2).collect();
        assert!(arm.contains("tray::show_main_window("), "{arm}");
    }

    /// The plugin panics at start on an address zbus cannot parse. There the app runs without it.
    #[test]
    fn a_session_bus_address_the_plugin_would_panic_on_is_not_used() {
        assert!(session_bus_is_sound(None), "the default address");
        for sound in [
            "unix:path=/run/user/1000/bus",
            "unix:abstract=/tmp/dbus-Xy12",
            "unix:path=/run/user/1000/bus,guid=0123456789abcdef0123456789abcdef",
        ] {
            assert!(session_bus_is_sound(Some(sound)), "{sound}");
        }
        for unsound in [
            "",
            "disabled:",
            "nonsense",
            "unix:",
            "unix:path=",
            "unix:path=,",
            "unix:foo=blah",
            "unix:path=/tmp/a,abstract=b",
            "unix:path=/tmp/a,guid=xyz",
            "unix:abstract=/tmp/a,guid=0123456789abcdef0123456789abcdef;unix:path=/b",
            "tcp:host=localhost",
        ] {
            assert!(!session_bus_is_sound(Some(unsound)), "{unsound}");
        }
    }
}
