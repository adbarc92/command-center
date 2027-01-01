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
#[cfg(windows)]
#[doc(hidden)]
pub use agent_host::job::{Job, JobPolicy};
mod agents;
mod antigravity;
// The benchmark runner (O8b): a fixed prompt set run against one profile, only after the operator
// confirms in a native dialog. Its results are read by the metrics view.
mod benchmark;
mod changes;
mod config;
// Daily Brief (O24): local-first morning digest, optional provisional audit, and decision-consolidated Spinoff cards.
pub mod daily_brief;
// Opening a file named in a terminal or a conversation in the operator's editor.
mod editor;
// Opening web and mail links from transcripts in the operator's own browser.
mod external;
// Feeds written by programs outside Vantage, shown in the sidebar (O5).
mod external_sources;
// Authenticated approval write-back and local HMAC seal bridge (A2 / A3).
pub mod approvals;
// Local project folder discovery for New session (N1).
mod folders;
// A repository's work graph, docs/work-graph.json, read for the graph pane.
mod graph;
// Handoff briefs in the known folders that are ready to be picked up.
mod handoffs;
// Claude Code session hook health inspection (O10).
mod hooks_health;
// Zero-token strategy and intel view (charter, drift checks, scorecards, digests).
pub mod intel_view;
// Zero-token portfolio Launch Radar indexer (pillars, work-graph, docs-hub, cached git/PRs).
pub mod launch_radar;
// Which sessions are running right now, read from the agents' own per-process records.
mod live;
// What a session used, in tokens per model, read from its saved transcripts (the metrics view).
mod metrics;
mod providers;
mod pty;
// Whether reading a path could connect to another computer.
mod reach;
mod recovery;
// Remote Control: reach Vantage sessions from a paired phone over the operator's private network.
pub mod constellation_adapters;
pub mod constellation_sidecar;
mod remote;
mod runtime_bus;
mod sessions;
// Unified Life + AI Task Brain adapter, L0 firewall, Cash Radar, intake store, and AI launcher.
pub mod task_brain;
mod tray;
// Fenced worker lanes (O15a): an untrusted worker run through `claude-worker`, its verdict decided
// here from the evidence, and the quota probe that paces dispatch.
pub mod workers;
// Wrap & Roll: closing out a session with `scripts/wrap-and-roll/wrap.mjs`, and the local record of
// how much friction it had.
mod wrap;

/// CHAT VIEW: the agent helper, for `examples/job_probe.rs`, which starts it outside the app to
/// check that a hard kill ends everything under it.
#[doc(hidden)]
pub use agent_host::{find_node, helper_dir, protocol, AgentHost, HelperEvent, HelperProcess};

/// PERF BENCHMARK: session sources exposed for frozen scale/idle-poller benchmark oracles.
#[doc(hidden)]
pub use antigravity::AntigravitySource;
#[doc(hidden)]
pub use sessions::{ClaudeCodeSource, SessionSource};

/// `Exit` is the last event there is, and not every way out passes through `ExitRequested` (macOS
/// ending the app does not): end whatever is still running in this process. After the teardown
/// below has run, that is nothing. Terminals in the session daemon carry on.
fn end_sessions_on_exit(host: &pty::Terminals, event: &tauri::RunEvent) {
    if matches!(event, tauri::RunEvent::Exit) {
        host.on_exit();
    }
}

/// SESSION DAEMON: quitting while the daemon keeps sessions running says so, since after it
/// there is no window and no tray icon to show them.
fn tell_sessions_keep_running(app: &tauri::AppHandle, terminals: &pty::Terminals) {
    use tauri_plugin_notification::NotificationExt;
    let live = terminals.live_count();
    let remote_on = remote::is_listening(app);
    if !terminals.keeps_sessions() || live == 0 {
        return;
    }
    let sessions = match live {
        1 => "1 session keeps running".to_owned(),
        n => format!("{n} sessions keep running"),
    };
    let remote_note = if remote_on {
        " Remote Control has stopped until Vantage is opened again."
    } else {
        ""
    };
    let _ = app
        .notification()
        .builder()
        .title("Vantage")
        .body(format!(
            "{sessions}. Open Vantage to see or end them.{remote_note}"
        ))
        .show();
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

/// PLAN USAGE (C7b): the same for a reading of the plan usage that is under way. It is told to
/// stop and waited for, briefly, while it ends its helper: on macOS and Linux nothing else would,
/// and `node` and `claude` would outlive the app.
fn end_plan_usage_on_exit(app: &tauri::AppHandle, event: &tauri::RunEvent) {
    if matches!(event, tauri::RunEvent::Exit) {
        if let Some(gate) = app.try_state::<Arc<agent_host::usage::PlanUsageGate>>() {
            gate.close();
            gate.idle_within(agent_host::usage::QUIT_GRACE);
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
        .manage(Arc::new(handoffs::HandoffIndex::default()))
        .manage(config::ConfigStore::default())
        .manage(external_sources::ExternalSources::default())
        .manage(tray::TrayState::default())
        .manage(remote::RemoteControl::default())
        .manage(remote::TaskBrainState::default())
        .manage(launch_radar::LaunchRadarState::default())
        .manage(intel_view::IntelViewState::default())
        // PLAN USAGE (C7b): lets one reading run at a time, and ends it when the app closes.
        // Nothing runs while the setting is off.
        .manage(Arc::new(agent_host::usage::PlanUsageGate::default()))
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
            handoffs::handoff_create,
            handoffs::handoff_close,
            handoffs::handoff_set_priority,
            daily_brief::daily_brief_local,
            daily_brief::daily_brief_remote,
            daily_brief::daily_brief_record_decisions,
            daily_brief::daily_brief_ack_provisional,
            daily_brief::daily_brief_mark_viewed,
            launch_radar::launch_radar_scan,
            launch_radar::launch_radar_refresh_prs,
            intel_view::intel_view_scan,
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
            folders::folders_discover,
            hooks_health::hooks_health_check,
            providers::provider_key_set,
            providers::provider_key_status,
            providers::provider_key_delete,
            providers::profile_keyed_set,
            providers::providers_discover,
            providers::provider_models,
            providers::local_endpoint_health,
            agents::local_endpoint_models,
            external::open_external,
            external_sources::external_sources_list,
            external_sources::external_source_add,
            external_sources::external_source_set,
            external_sources::external_source_remove,
            external_sources::external_sources_read,
            // EXTERNAL APPROVAL WRITE-BACK (A2; provisional ADR 0017).
            approvals::approvals_decide,
            approvals::approvals_decide_batch,
            approvals::approvals_list_receipts,
            approvals::approvals_verify_chain,
            approvals::approvals_list_pending,
            changes::git_changes,
            changes::git_diff,
            changes::checkpoints::git_checkpoints,
            changes::checkpoints::git_scoped_changes,
            changes::checkpoints::git_scoped_diff,
            changes::checkpoints::git_revert_checkpoint,
            changes::git_worktree_create,
            tray::tray_set_waiting,
            tray::window_is_shown,
            editor::open_in_editor,
            // CHAT VIEW (contract: the chat view's wire contract; events on `chat://event`).
            agent_host::commands::chat_open,
            agent_host::commands::chat_send,
            agent_host::commands::chat_cancel,
            agent_host::commands::chat_interrupt,
            agent_host::commands::chat_set_mode,
            agent_host::commands::chat_set_model,
            agent_host::commands::chat_answer,
            agent_host::commands::chat_query,
            agent_host::commands::chat_close,
            agent_host::commands::chat_attach,
            agent_host::commands::chats_list,
            // REMOTE CONTROL (off by default; spec: docs/superpowers/specs/remote-control-design.md).
            remote::remote_status,
            remote::remote_create_intake_token,
            remote::remote_revoke_intake_token,
            remote::remote_intake_token_status,
            remote::constellation_status,
            remote::remote_turn_on,
            remote::remote_turn_off,
            remote::remote_pair_start,
            remote::remote_pair_cancel,
            remote::remote_device_revoke,
            remote::remote_set_push_project_names,
            remote::remote_publish_sessions,
            // TASK BRAIN (spec: docs/superpowers/specs/2026-12-19-phone-first-task-brain-design.md).
            remote::task_brain_snapshot,
            remote::task_brain_intake,
            remote::task_brain_approve,
            remote::task_brain_port,
            remote::task_brain_split,
            remote::task_brain_resume,
            remote::task_brain_create_intake_token,
            remote::task_brain_revoke_intake_token,
            remote::task_brain_has_intake_token,
            // FENCED WORKER LANES (O15a).
            workers::worker_quota,
            workers::worker_dispatch,
            // WRAP & ROLL: runs only when the operator asks for it.
            wrap::wrap_and_roll,
            // PLAN USAGE (C7b; off by default; spec: docs/research/2026-12-06-c7a-plan-usage-source.md).
            agent_host::usage::plan_usage_read,
            // BENCHMARK RUNNER (O8b): nothing starts without the operator's native confirmation.
            benchmark::benchmark_plan,
            benchmark::benchmark_confirm,
            benchmark::benchmark_start,
            benchmark::benchmark_stop,
            benchmark::benchmark_runs,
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

            // RUNTIME BUS: internal lifecycle events across Rust subsystems. Managed before chats
            // so `agent_host::commands::manage` binds to it and tray updates follow chat state.
            let bus = runtime_bus::RuntimeBus::new();
            {
                let tray_app = app.handle().clone();
                bus.subscribe(move |_| tray::refresh(&tray_app));
            }
            // PLAN USAGE (C7b): a chat's `rate_limit_event` tells the page to read the usage again.
            agent_host::usage::forward_rate_limits(app.handle(), &bus);
            app.manage(bus);

            // MODEL PROVIDERS: the credential store, named after this build's identifier, and
            // the native confirmation. Before the chats, which read keys through it.
            app.manage(providers::manage(app.handle()));

            // EXTERNAL APPROVALS (A2): OS-keyed HMAC seal engine, after Providers.
            app.manage(approvals::manage(app.handle()));

            // CHAT VIEW: the chats' state. It starts nothing: the helper starts with the first
            // chat that opens.
            app.manage(agent_host::commands::manage(app.handle()));

            // BENCHMARK RUNNER: after the chats and the providers, which it uses. It starts
            // nothing either.
            app.manage(benchmark::manage(app.handle()));

            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }

            // SESSIONS: who hosts the terminals, this process or the session daemon, decided
            // once from the `sessionDaemon` setting. After the log, which says why the app hosts
            // them if the setting is on and it does.
            app.manage(Arc::new(pty::Terminals::new(app.handle())));

            // REMOTE CONTROL: subscribe to live chat events and RuntimeBus, then start the
            // listener if the operator has turned it on.
            app.manage(constellation_sidecar::SidecarProcess::start());
            remote::attach_runtime(app.handle());
            remote::start_if_on(app.handle());

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if let Some(terminals) = app_handle.try_state::<Arc<pty::Terminals>>() {
                end_sessions_on_exit(&terminals, &event);
            }
            end_chats_on_exit(app_handle, &event);
            end_plan_usage_on_exit(app_handle, &event);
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
                // PLAN USAGE (C7b): a reading under way is told to stop now, so that its helper
                // is ended while the rest is torn down. `end_plan_usage_on_exit` waits for it.
                if let Some(gate) = app_handle.try_state::<Arc<agent_host::usage::PlanUsageGate>>()
                {
                    gate.close();
                }
                // REMOTE CONTROL: stop the listener after notifying about daemon sessions.
                let remote_stopping = app_handle.clone();
                // CHAT VIEW: the chat helper is told to close its chats and given up to
                // `QUIT_GRACE` to exit, alongside the terminals' teardown rather than after it.
                // Then its job ends whatever is left.
                let chats = app_handle
                    .try_state::<Arc<agent_host::Channels>>()
                    .map(|chats| Arc::clone(chats.inner()));
                let chats_ending = chats.map(|chats| {
                    std::thread::spawn(move || chats.shutdown(agent_host::commands::QUIT_GRACE))
                });
                // End every live terminal's process tree that this app hosts, so no agent CLI
                // outlives it. Bounded: about a second. The session daemon's keep running,
                // unless the operator chose to end them.
                if let Some(terminals) = app_handle.try_state::<Arc<pty::Terminals>>() {
                    tell_sessions_keep_running(app_handle, &terminals);
                    terminals.on_quit();
                }
                remote::stop_at_quit(&remote_stopping);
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
mod exit_tests {
    use super::*;
    use std::collections::HashMap;

    struct Nothing;
    impl pty::PtyEvents for Nothing {
        fn data(&self, _: &str, _: u64, _: &[u8]) {}
        fn exit(&self, _: &str, _: Option<i64>) {}
    }

    /// Not every way out passes through `ExitRequested` first (macOS ending the app does not).
    #[test]
    fn the_exit_event_ends_every_terminal_the_app_hosts_however_the_app_got_there() {
        let terminals = pty::Terminals::default();
        let args: Vec<String> = if cfg!(windows) {
            [
                "-NoLogo",
                "-NoProfile",
                "-Command",
                "Start-Sleep -Seconds 600",
            ]
            .map(str::to_owned)
            .to_vec()
        } else {
            vec!["-c".into(), "sleep 600".into()]
        };
        let env = cfg!(unix).then(|| HashMap::from([("SHELL".to_owned(), "/bin/sh".to_owned())]));
        let request = pty::PtySpawnRequest {
            pty_id: "p1".into(),
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            program: String::new(),
            args,
            env,
            cols: 80.0,
            rows: 24.0,
            session_id: None,
            profile_id: None,
            title: None,
            resume: false,
            prompt: None,
        };
        terminals.spawn(request, Arc::new(Nothing)).unwrap();
        end_sessions_on_exit(&terminals, &tauri::RunEvent::Ready);
        assert_eq!(terminals.live_count(), 1);

        end_sessions_on_exit(&terminals, &tauri::RunEvent::Exit);
        assert_eq!(terminals.live_count(), 0);
        assert_eq!(terminals.local().list().len(), 1);
        // After the teardown that `ExitRequested` runs, it is one more call that does nothing.
        end_sessions_on_exit(&terminals, &tauri::RunEvent::Exit);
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

    /// Tauri looks up state by its exact type and panics if it is missing at startup.
    #[test]
    fn approvals_look_up_the_registered_provider_state_after_registration() {
        use super::providers::{manage, Providers};
        use std::sync::Arc;

        let _: fn(&tauri::AppHandle) -> Arc<Providers> = manage;
        let setup = code();
        let providers = setup
            .find("app.manage(providers::manage(app.handle()))")
            .expect("providers registered");
        let approvals = setup
            .find("app.manage(approvals::manage(app.handle()))")
            .expect("approvals registered");
        assert!(providers < approvals);

        let (_, body) = include_str!("approvals.rs")
            .split_once("pub fn manage(")
            .expect("approvals startup");
        let lookup: String = body
            .lines()
            .take_while(|line| !line.starts_with('}'))
            .filter(|line| !line.trim_start().starts_with("//"))
            .collect();
        assert!(lookup.contains("app.state::<Arc<Providers>>()"));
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
