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
//  - `pty`: the terminals those agents run in.
//  - `config`: persisted app config (`config_get` / `config_set`) and the folder picker.
//  - `tray`: closing the window hides it behind a tray icon while sessions are live.
mod config;
// Opening web and mail links from transcripts in the operator's own browser.
mod external;
// Which sessions are running right now, read from the agents' own per-process records.
mod live;
mod pty;
mod sessions;
mod tray;

/// `Exit` is the last event there is, and not every way out passes through `ExitRequested` (macOS
/// ending the app does not): end whatever is still running. After the teardown below has run,
/// that is nothing.
fn end_sessions_on_exit(host: &pty::PtyHost, event: &tauri::RunEvent) {
    if matches!(event, tauri::RunEvent::Exit) {
        host.kill_all();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // SESSION ORGANIZER: the native folder picker behind `pick_folder`.
        .plugin(tauri_plugin_dialog::init())
        // SESSION ORGANIZER: the session index (with its summary cache), the pty host, the
        // config writer lock and the tray's menu handle. `Arc` where a command hands the state
        // to the blocking pool.
        .manage(Arc::new(sessions::SessionIndex::default()))
        .manage(Arc::new(pty::PtyHost::default()))
        .manage(config::ConfigStore::default())
        .manage(tray::TrayState::default())
        // SESSION ORGANIZER: closing the main window while sessions are live hides it behind a
        // tray icon instead of ending them.
        .on_window_event(tray::on_window_event)
        .invoke_handler(tauri::generate_handler![
            // SESSION ORGANIZER (contract: src/lib/sessions/types.ts).
            sessions::sessions_scan,
            sessions::session_transcript,
            live::sessions_live,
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
            if let tauri::RunEvent::ExitRequested { api, .. } = event {
                // `app_handle.exit(0)` below re-emits `ExitRequested`. Preventing that
                // re-entry too would call this handler forever: the process never exits and
                // spins the event loop at ~100% of a core with no window (Gate-5 item 1.9b,
                // measured at 309 s of CPU in Smoke run 2). Let every later request through.
                if !SHUTDOWN_GUARD.should_prevent_exit() {
                    return;
                }
                api.prevent_exit();
                // End every live terminal's process tree, so no agent CLI outlives the app.
                // Bounded: about a second.
                app_handle.state::<Arc<pty::PtyHost>>().kill_all();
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
