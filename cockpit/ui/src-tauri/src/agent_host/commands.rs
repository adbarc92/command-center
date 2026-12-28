//! CHAT VIEW: the Tauri commands the chat tabs call, and what `chat_open` checks before a chat
//! starts. A chat that cannot start says why, and the session stays a terminal.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};

use super::channels::{AnswerOutcome, Channels, ChatListing, ChatSnapshot, OpenRequest};
use super::protocol::{AdapterKind, Delivery, PermissionMode, QueryMethod};
use crate::antigravity::ANTIGRAVITY;
use crate::config::{self, AppConfig, ConfigStore, LaunchProfile};
use crate::providers::{self, KeyStore, RedactedEnv};
use crate::reach;

/// Tauri event name carrying [`super::channels::ChatEnvelope`] payloads to the active page.
pub const CHAT_EVENT: &str = "chat://event";
const UNSUPPORTED_PLATFORM: &str = "Chat is not supported on this platform";
/// How long quitting waits for the helper to close its chats.
pub const QUIT_GRACE: Duration = Duration::from_millis(2500);
const CHANNEL_ID_MAX_CHARS: usize = 128;
const BENCHMARK_CHANNEL_FORBIDDEN: &str =
    "Benchmark channels are managed by the benchmark runner, not chat commands.";

/// Rejects benchmark channel IDs on webview `chat_*` commands so the page cannot open, steer,
/// answer, inspect, or close a benchmark's agent directly.
pub(crate) fn reject_benchmark_channel(channel_id: &str) -> Result<(), String> {
    if crate::benchmark::is_benchmark_channel(channel_id) {
        return Err(BENCHMARK_CHANNEL_FORBIDDEN.into());
    }
    Ok(())
}

/// Benchmark channels stay internal to Rust listeners and the runtime bus; their events are never
/// emitted to the webview over `chat://event`.
fn should_emit_chat_event(channel_id: &str) -> bool {
    !crate::benchmark::is_benchmark_channel(channel_id)
}

/// What `chat_open` was asked.
#[derive(Debug, Clone)]
pub struct OpenArgs {
    pub channel_id: String,
    pub session_id: String,
    pub resume: bool,
    pub cwd: String,
    pub profile_id: String,
    pub permission_mode: PermissionMode,
    pub model: Option<String>,
}

/// The chat `args` asks for, checked: the folder, the profile and the agent CLI it runs. A profile
/// that holds a key has it resolved from `keys`; one that cannot be stops the open.
pub fn plan_open(
    config: &AppConfig,
    args: OpenArgs,
    find_claude: &dyn Fn(&LaunchProfile, &Path) -> Result<PathBuf, String>,
    keys: &dyn KeyStore,
) -> Result<OpenRequest, String> {
    let OpenArgs {
        channel_id,
        session_id,
        resume,
        cwd,
        profile_id,
        permission_mode,
        model,
    } = args;
    if channel_id.is_empty() || channel_id.chars().count() > CHANNEL_ID_MAX_CHARS {
        return Err("A chat needs an id.".into());
    }
    // It reaches the agent CLI's command line.
    if !crate::sessions::is_session_id(&session_id) {
        return Err(format!("{session_id:?} is not a session id."));
    }
    let dir = check_cwd(&cwd)?;
    let profile = config
        .profiles
        .iter()
        .find(|p| p.id == profile_id)
        .ok_or("That launch profile no longer exists.")?;

    let native = providers::uses_local_native(profile);
    let (adapter, adapter_args, profile_model) = match profile.source.as_deref() {
        _ if native => {
            chat_args(profile)?;
            (AdapterKind::LocalNative, Vec::new(), None)
        }
        Some(crate::sessions::CLAUDE_CODE) => {
            chat_args(profile)?;
            (AdapterKind::Claude, Vec::new(), None)
        }
        Some(ANTIGRAVITY) => {
            let default_model = acp_profile_model(profile)?;
            (
                AdapterKind::Acp,
                vec!["acp".to_owned(), "--stdio".to_owned()],
                default_model,
            )
        }
        _ => {
            return Err(format!(
                "{} does not have a chat adapter (only Claude Code and Antigravity profiles open as chats).",
                profile.label
            ));
        }
    };

    // The helper's own loop starts no agent CLI, so none has to be installed.
    let program = if native {
        PathBuf::new()
    } else {
        find_claude(profile, &dir)?
    };
    let keyed = providers::is_keyed(profile);
    let (mut env, remove_env) = if keyed {
        providers::keyed_chat_secrets_here(profile, keys)?
    } else {
        (
            profile
                .env
                .iter()
                .flatten()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect::<std::collections::BTreeMap<_, _>>()
                .into(),
            providers::local_removals_here(profile),
        )
    };
    let chosen_model = model
        .map(|m| m.trim().to_owned())
        .filter(|m| !m.is_empty())
        .or(profile_model);
    let is_local = native || providers::is_local_or_custom_endpoint(profile);
    providers::check_local_endpoint(profile)?;
    providers::isolate_local(profile, chosen_model.as_deref(), &mut env);
    if native {
        providers::spell_out_local_native(profile, &mut env);
    }
    // Auto leaves what to allow to a classifier in Anthropic's cloud: here, the operator is asked.
    let permission_mode = match permission_mode {
        PermissionMode::Auto if is_local => PermissionMode::Default,
        asked => asked,
    };

    Ok(OpenRequest {
        channel_id,
        session_id,
        resume,
        cwd,
        permission_mode,
        claude_path: program.to_string_lossy().into_owned(),
        env,
        remove_env,
        profile_id,
        keyed,
        adapter,
        args: adapter_args,
        model: chosen_model,
        lean_context: is_local,
    })
}

/// Validates an Antigravity launch profile's arguments for ACP chat mode and returns any default
/// `--model` configured on `new_args`.
fn acp_profile_model(profile: &LaunchProfile) -> Result<Option<String>, String> {
    let mut default_model = None;
    let mut i = 0;
    while i < profile.new_args.len() {
        match profile.new_args[i].as_str() {
            "--model" | "-m" => {
                if let Some(val) = profile.new_args.get(i + 1) {
                    if !val.trim().is_empty() {
                        default_model = Some(val.trim().to_owned());
                    }
                    i += 2;
                    continue;
                }
                return Err(format!(
                    "The profile {} passes `{}` without a model name.",
                    profile.label, profile.new_args[i]
                ));
            }
            "--conversation" | "-r" | "--resume" | "{sessionId}" => {
                i += 1;
            }
            other => {
                return Err(format!(
                    "The profile {} passes `{other}` to Antigravity, which a chat cannot do yet.",
                    profile.label
                ));
            }
        }
    }
    Ok(default_model)
}

/// MODEL PROVIDERS: a keyed chat's `claude`, environment and `remove_env`, from the saved profile
/// now. On a local endpoint every model Claude Code asks for is `chosen_model`, the chat's own.
pub fn plan_keyed_reopen(
    config: &AppConfig,
    profile_id: &str,
    cwd: &str,
    chosen_model: Option<&str>,
    find_claude: &dyn Fn(&LaunchProfile, &Path) -> Result<PathBuf, String>,
    keys: &dyn KeyStore,
) -> Result<(String, RedactedEnv, Vec<String>), String> {
    let profile = config
        .profiles
        .iter()
        .find(|p| p.id == profile_id)
        .ok_or("That launch profile no longer exists.")?;
    if !providers::is_keyed(profile) {
        return Err(format!(
            "{} no longer holds a key: start a new chat with it.",
            profile.label
        ));
    }
    chat_args(profile)?;
    // The profile can have lost its address since the chat opened.
    providers::check_local_endpoint(profile)?;
    let native = providers::uses_local_native(profile);
    // Looked for even so: the chat may have opened in Claude Code, before the profile changed.
    let claude = match find_claude(profile, &check_cwd(cwd)?) {
        Err(_) if native => PathBuf::new(),
        found => found?,
    };
    let (mut env, remove_env) = providers::keyed_chat_secrets_here(profile, keys)?;
    providers::isolate_local(profile, chosen_model, &mut env);
    if native {
        providers::spell_out_local_native(profile, &mut env);
    }
    Ok((claude.to_string_lossy().into_owned(), env, remove_env))
}

/// [`plan_open`], then open it.
pub fn open_chat(
    chats: &Arc<Channels>,
    config: &AppConfig,
    args: OpenArgs,
    find_claude: &dyn Fn(&LaunchProfile, &Path) -> Result<PathBuf, String>,
    keys: &dyn KeyStore,
) -> Result<(), String> {
    chats.open(plan_open(config, args, find_claude, keys)?)
}

/// A profile's arguments, as a chat has them. The session id and resuming are the chat's own
/// business; any other argument has no equivalent, and the reason is the error.
pub fn chat_args(profile: &LaunchProfile) -> Result<(), String> {
    const CHATS_OWN: [&str; 3] = ["--session-id", "--resume", "{sessionId}"];
    let args = profile
        .new_args
        .iter()
        .chain(profile.resume_args.iter().flatten());
    for arg in args {
        if !CHATS_OWN.contains(&arg.as_str()) {
            return Err(format!(
                "The profile {} passes `{arg}` to Claude Code, which a chat cannot do yet.",
                profile.label
            ));
        }
    }
    Ok(())
}

/// A working directory a chat may open in: not on another computer, whatever links lead there.
/// The terminal path asks the operator about a network folder first; a chat does not open in one.
fn check_cwd(cwd: &str) -> Result<PathBuf, String> {
    if cwd.trim().is_empty() {
        return Err("A chat needs a folder to work in.".into());
    }
    let dir = PathBuf::from(cwd);
    // Before anything reads the folder: reading it is what connects.
    if reach::walk(&dir, None, &reach::link_at, &reach::is_network_drive).is_err() {
        return Err(format!(
            "{cwd} is on another computer, so it opens as a terminal, not a chat."
        ));
    }
    if !dir.is_dir() {
        return Err(format!("The folder {cwd} does not exist."));
    }
    Ok(dir)
}

/// The `claude` a profile runs, as the SDK must be given it: the program itself, never an npm
/// `.cmd` shim, which only `cmd.exe` can run.
pub fn find_claude(profile: &LaunchProfile, cwd: &Path) -> Result<PathBuf, String> {
    use crate::pty::resolve::{find_program, is_launchable, SearchEnv};
    // The profile's variables over this process's, as the terminal has them.
    let var = |name: &str| {
        let own = profile.env.iter().flatten().find(|(key, _)| {
            if cfg!(windows) {
                key.eq_ignore_ascii_case(name)
            } else {
                *key == name
            }
        });
        own.map(|(_, value)| value.clone())
            .or_else(|| std::env::var(name).ok())
    };
    let (path, pathext) = (var("PATH"), var("PATHEXT"));
    let home = var(if cfg!(windows) { "USERPROFILE" } else { "HOME" });
    let found = find_program(
        &profile.program,
        &SearchEnv {
            windows: cfg!(windows),
            path: path.as_deref(),
            pathext: pathext.as_deref(),
            home: home.as_deref(),
            system_dir: None,
            cwd,
            is_file: &is_launchable,
        },
    )
    .ok_or_else(|| format!("`{}` was not found on PATH.", profile.program))?;
    let extension = found
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    match extension.as_str() {
        "cmd" | "bat" => follow_cmd_shim(&found).ok_or_else(|| {
            format!(
                "{} is a script that does not say which Claude Code it starts.",
                found.display()
            )
        }),
        "exe" | "js" | "mjs" => Ok(found),
        "" if !cfg!(windows) => Ok(found),
        _ => Err(format!("{} cannot be run in a chat.", found.display())),
    }
}

/// What an npm `.cmd` shim runs: the last `"%dp0%\…"` in it that names a `.js`, `.mjs` or `.exe`
/// that exists.
pub fn follow_cmd_shim(shim: &Path) -> Option<PathBuf> {
    /// A shim is a few hundred bytes.
    const SHIM_MAX_BYTES: u64 = 64 * 1024;
    const MARK: &str = "\"%dp0%\\";
    if std::fs::metadata(shim).ok()?.len() > SHIM_MAX_BYTES {
        return None;
    }
    let text = std::fs::read_to_string(shim).ok()?;
    // Lower case for the search only: it keeps every byte where it was.
    let lower = text.to_ascii_lowercase();
    let mut last = None;
    let mut from = 0;
    while let Some(at) = lower[from..].find(MARK) {
        let start = from + at + MARK.len();
        let Some(len) = lower[start..].find('"') else {
            break;
        };
        let named = &lower[start..start + len];
        if [".js", ".mjs", ".exe"]
            .iter()
            .any(|ext| named.ends_with(ext))
        {
            last = Some(&text[start..start + len]);
        }
        from = start + len + 1;
    }
    let relative = last?.replace('\\', std::path::MAIN_SEPARATOR_STR);
    let target = shim.parent()?.join(relative);
    target.is_file().then_some(target)
}

/// The app's chats: nothing runs until the first one opens. Events go to the active page as
/// `chat://event` (respecting WebView2 page recovery isolation); the helper's log is
/// `agent-host.log` in the app's log folder.
pub fn manage(app: &AppHandle) -> Arc<Channels> {
    let log_dir = app
        .path()
        .app_log_dir()
        .unwrap_or_else(|_| std::env::temp_dir());
    let helper_dir = super::helper_dir(app.path().resource_dir().ok().as_deref());
    let emitter = app.clone();
    let chats = Channels::new(
        super::helper_spawner(helper_dir, log_dir.join("agent-host.log"), None),
        Box::new(move |envelope| {
            if should_emit_chat_event(&envelope.channel_id) {
                let _ = emitter.emit_to(crate::recovery::page(&emitter), CHAT_EVENT, &envelope);
            }
        }),
    );
    if let Some(bus) = app.try_state::<Arc<crate::runtime_bus::RuntimeBus>>() {
        chats.set_bus(Arc::clone(bus.inner()));
    }
    let reopener = app.clone();
    chats.set_keyed_reopen(Box::new(move |profile_id, cwd, model| {
        let store = reopener.state::<ConfigStore>();
        let config = config::load(&reopener, &store)?;
        let providers = reopener.state::<Arc<providers::Providers>>();
        plan_keyed_reopen(
            &config,
            profile_id,
            cwd,
            model,
            &find_claude,
            &*providers.keys,
        )
    }));
    chats
}

/// `chat_open {channelId, sessionId, resume, cwd, profileId, permissionMode, model?}`
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn chat_open(
    app: AppHandle,
    chats: tauri::State<'_, Arc<Channels>>,
    store: tauri::State<'_, ConfigStore>,
    channel_id: String,
    session_id: String,
    resume: bool,
    cwd: String,
    profile_id: String,
    permission_mode: PermissionMode,
    model: Option<String>,
) -> Result<(), String> {
    if !cfg!(any(windows, unix)) {
        return Err(UNSUPPORTED_PLATFORM.into());
    }
    reject_benchmark_channel(&channel_id)?;
    let config = config::load(&app, &store)?;
    let chats = Arc::clone(chats.inner());
    let keys = Arc::clone(&app.state::<Arc<providers::Providers>>().keys);
    let keyed = config
        .profiles
        .iter()
        .find(|p| p.id == profile_id && providers::is_keyed(p))
        .cloned()
        .map(|p| (p, cwd.clone()));
    let args = OpenArgs {
        channel_id,
        session_id,
        resume,
        cwd,
        profile_id,
        permission_mode,
        model,
    };
    // It looks at the disk and starts a process.
    tauri::async_runtime::spawn_blocking(move || {
        open_chat(&chats, &config, args, &find_claude, &*keys)
    })
    .await
    .map_err(|e| format!("could not open the chat: {e}"))??;
    // After the folder is checked: reading one on another computer connects to it.
    if let Some((profile, cwd)) = keyed {
        providers::warn_project_redirects(&app, &profile, &cwd);
    }
    Ok(())
}

/// `chat_send {channelId, uuid, text, delivery?}`; with no delivery, `steer`.
#[tauri::command]
pub async fn chat_send(
    chats: tauri::State<'_, Arc<Channels>>,
    channel_id: String,
    uuid: String,
    text: String,
    delivery: Option<Delivery>,
) -> Result<(), String> {
    reject_benchmark_channel(&channel_id)?;
    let chats = Arc::clone(chats.inner());
    let delivery = delivery.unwrap_or_default();
    // A channel that has to reopen starts the helper again.
    tauri::async_runtime::spawn_blocking(move || chats.send(&channel_id, &uuid, &text, delivery))
        .await
        .map_err(|e| format!("could not send: {e}"))?
}

/// `chat_cancel {channelId, uuid}` — cancel a single unread queued or steering message.
#[tauri::command]
pub async fn chat_cancel(
    chats: tauri::State<'_, Arc<Channels>>,
    channel_id: String,
    uuid: String,
) -> Result<(), String> {
    reject_benchmark_channel(&channel_id)?;
    let chats = Arc::clone(chats.inner());
    tauri::async_runtime::spawn_blocking(move || chats.cancel(&channel_id, &uuid))
        .await
        .map_err(|e| format!("could not cancel message: {e}"))?
}

/// `chat_interrupt {channelId}`
#[tauri::command]
pub async fn chat_interrupt(
    chats: tauri::State<'_, Arc<Channels>>,
    channel_id: String,
) -> Result<(), String> {
    reject_benchmark_channel(&channel_id)?;
    chats.interrupt(&channel_id)
}

/// `chat_set_mode {channelId, mode}`
#[tauri::command]
pub async fn chat_set_mode(
    chats: tauri::State<'_, Arc<Channels>>,
    channel_id: String,
    mode: PermissionMode,
) -> Result<(), String> {
    reject_benchmark_channel(&channel_id)?;
    chats.set_mode(&channel_id, mode)
}

/// `chat_set_model {channelId, model}`
#[tauri::command]
pub async fn chat_set_model(
    chats: tauri::State<'_, Arc<Channels>>,
    channel_id: String,
    model: String,
) -> Result<(), String> {
    reject_benchmark_channel(&channel_id)?;
    chats.set_model(&channel_id, &model)
}

/// `chat_answer {channelId, requestId, result} -> 'ok' | 'stale'`
#[tauri::command]
pub async fn chat_answer(
    chats: tauri::State<'_, Arc<Channels>>,
    channel_id: String,
    request_id: String,
    result: Value,
) -> Result<AnswerOutcome, String> {
    reject_benchmark_channel(&channel_id)?;
    chats.answer(&channel_id, &request_id, result)
}

/// `chat_query {channelId, method, args} -> the value`
#[tauri::command]
pub async fn chat_query(
    chats: tauri::State<'_, Arc<Channels>>,
    channel_id: String,
    method: QueryMethod,
    args: Option<Vec<Value>>,
) -> Result<Value, String> {
    reject_benchmark_channel(&channel_id)?;
    let chats = Arc::clone(chats.inner());
    // It waits for the helper's answer.
    tauri::async_runtime::spawn_blocking(move || {
        chats.query(&channel_id, method, args.unwrap_or_default())
    })
    .await
    .map_err(|e| format!("the query failed: {e}"))?
}

/// `chat_close {channelId}`
#[tauri::command]
pub async fn chat_close(
    chats: tauri::State<'_, Arc<Channels>>,
    channel_id: String,
) -> Result<(), String> {
    reject_benchmark_channel(&channel_id)?;
    chats.close(&channel_id);
    Ok(())
}

/// `chat_attach {channelId} -> {seq, sessionId, status, mode, pending, unread}`
#[tauri::command]
pub async fn chat_attach(
    chats: tauri::State<'_, Arc<Channels>>,
    channel_id: String,
) -> Result<ChatSnapshot, String> {
    reject_benchmark_channel(&channel_id)?;
    chats.attach(&channel_id)
}

/// `chats_list -> {channelId, sessionId, status, profileId}[]`. A benchmark's agent is not a chat
/// tab's, so a reloaded page is not given it to take back.
#[tauri::command]
pub async fn chats_list(
    chats: tauri::State<'_, Arc<Channels>>,
) -> Result<Vec<ChatListing>, String> {
    Ok(tabs_chats(chats.list()))
}

/// The chats that belong to chat tabs.
pub fn tabs_chats(mut chats: Vec<ChatListing>) -> Vec<ChatListing> {
    chats.retain(|chat| !crate::benchmark::is_benchmark_channel(&chat.channel_id));
    chats
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_host::channels::{HelperLink, Spawn};
    use crate::agent_host::protocol::HostCommand;
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;

    fn tmp_dir(tag: &str) -> PathBuf {
        static N: AtomicUsize = AtomicUsize::new(0);
        let n = N.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "vantage-chat-commands-{tag}-{}-{n}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn claude_profile() -> LaunchProfile {
        AppConfig::default()
            .profiles
            .into_iter()
            .find(|p| p.id == "claude")
            .unwrap()
    }

    fn args(cwd: &str) -> OpenArgs {
        OpenArgs {
            channel_id: "c1".into(),
            session_id: "3c65e413-4448-41b2-bec4-d6b28ee32e1d".into(),
            resume: true,
            cwd: cwd.into(),
            profile_id: "claude".into(),
            permission_mode: PermissionMode::Auto,
            model: None,
        }
    }

    fn no_keys() -> crate::providers::FakeKeyStore {
        crate::providers::FakeKeyStore::default()
    }

    fn claude_at(_: &LaunchProfile, _: &Path) -> Result<PathBuf, String> {
        Ok(PathBuf::from("C:/tools/claude.exe"))
    }

    struct Nothing;

    impl HelperLink for Nothing {
        fn send(&self, _: &HostCommand) -> std::io::Result<()> {
            Ok(())
        }
        fn pid(&self) -> u32 {
            1
        }
        fn shutdown(self: Box<Self>, _: Duration) {}
    }

    /// Channels whose helper is nothing, and how many times one was started.
    fn counting() -> (Arc<Channels>, Arc<AtomicUsize>) {
        let started = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&started);
        let spawn: Box<Spawn> = Box::new(move || {
            count.fetch_add(1, Ordering::SeqCst);
            let (_tx, rx) = mpsc::channel();
            Ok((Box::new(Nothing) as Box<dyn HelperLink>, rx))
        });
        (Channels::new(spawn, Box::new(|_| {})), started)
    }

    #[test]
    fn chat_open_refuses_an_unapproved_unc_cwd() {
        let (chats, started) = counting();
        let config = AppConfig::default();
        // UNC paths are Windows's; elsewhere they are names with backslashes in them.
        let unc: &[&str] = if cfg!(windows) {
            &[
                r"\\attacker.invalid\share\proj",
                "//attacker.invalid/share/proj",
                r"\\?\UNC\attacker.invalid\share\proj",
            ]
        } else {
            &[]
        };
        for cwd in unc {
            let err = open_chat(&chats, &config, args(cwd), &claude_at, &no_keys()).unwrap_err();
            assert!(err.contains("another computer"), "{cwd}: {err}");
        }
        assert_eq!(started.load(Ordering::SeqCst), 0, "nothing was started");
        assert!(chats.list().is_empty());

        // A folder on this machine opens.
        let dir = tmp_dir("local");
        let cwd = dir.to_string_lossy().replace('\\', "/");
        open_chat(&chats, &config, args(&cwd), &claude_at, &no_keys()).unwrap();
        assert_eq!(started.load(Ordering::SeqCst), 1);
        assert_eq!(chats.list().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_chat_is_planned_from_the_profile() {
        let dir = tmp_dir("plan");
        let cwd = dir.to_string_lossy().replace('\\', "/");
        let mut config = AppConfig::default();
        config.profiles[0].env = Some([("ANTHROPIC_MODEL".to_owned(), "x".to_owned())].into());
        let planned = plan_open(&config, args(&cwd), &claude_at, &no_keys()).unwrap();
        assert_eq!(
            planned,
            OpenRequest {
                channel_id: "c1".into(),
                session_id: "3c65e413-4448-41b2-bec4-d6b28ee32e1d".into(),
                resume: true,
                cwd: cwd.clone(),
                permission_mode: PermissionMode::Auto,
                claude_path: "C:/tools/claude.exe".into(),
                env: BTreeMap::from([("ANTHROPIC_MODEL".to_owned(), "x".to_owned())]).into(),
                remove_env: Vec::new(),
                profile_id: "claude".into(),
                keyed: false,
                adapter: AdapterKind::Claude,
                args: Vec::new(),
                model: None,
                lean_context: false,
            }
        );

        let refused =
            |args: OpenArgs, config: &AppConfig| plan_open(config, args, &claude_at, &no_keys());
        // Not a profile, not Claude Code, no such folder, no session id fit for a command line.
        let mut other = args(&cwd);
        other.profile_id = "nope".into();
        assert!(refused(other, &config).is_err());
        let mut shell = args(&cwd);
        shell.profile_id = "shell".into();
        assert!(refused(shell, &config).is_err());
        assert!(refused(args(&format!("{cwd}/missing")), &config).is_err());
        assert!(refused(args(""), &config).is_err());
        for id in ["--dangerously-skip-permissions", "", "a b"] {
            let mut bad = args(&cwd);
            bad.session_id = id.into();
            assert!(refused(bad, &config).is_err(), "{id:?}");
        }
        let mut bad = args(&cwd);
        bad.channel_id = String::new();
        assert!(refused(bad, &config).is_err());
        // `claude` not found is the reason given.
        let err = plan_open(
            &config,
            args(&cwd),
            &|_: &LaunchProfile, _: &Path| Err("`claude` was not found on PATH.".to_owned()),
            &no_keys(),
        )
        .unwrap_err();
        assert!(err.contains("not found"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// MODEL PROVIDERS: a keyed profile's key reaches the open command, and nothing that prints.
    #[test]
    fn a_keyed_chat_is_planned_with_its_key_and_the_scrub() {
        use crate::providers::{FakeKeyStore, KeyRef, KeyStore, Secret, SCRUB};
        const CANARY: &str = "sk-ant-FAKE-chat-canary-0123";
        let dir = tmp_dir("keyed");
        let cwd = dir.to_string_lossy().replace('\\', "/");
        let mut config = AppConfig::default();
        config.profiles[0].env = Some(
            [(
                "ANTHROPIC_BASE_URL".to_owned(),
                "http://127.0.0.1:9".to_owned(),
            )]
            .into(),
        );
        config.profiles[0].secret_env = Some(
            [(
                "ANTHROPIC_AUTH_TOKEN".to_owned(),
                KeyRef {
                    keychain: "k1".into(),
                },
            )]
            .into(),
        );
        let keys = FakeKeyStore::default();
        // Not saved on this computer: no start.
        let err = plan_open(&config, args(&cwd), &claude_at, &keys).unwrap_err();
        assert!(err.contains("not saved on this computer"), "{err}");

        keys.set("k1", &Secret::new(CANARY.into())).unwrap();
        let planned = plan_open(&config, args(&cwd), &claude_at, &keys).unwrap();
        assert!(planned.keyed);
        assert_eq!(planned.env.get("ANTHROPIC_AUTH_TOKEN"), Some(CANARY));
        assert_eq!(
            planned.env.get("ANTHROPIC_BASE_URL"),
            Some("http://127.0.0.1:9")
        );
        assert_eq!(planned.env.get(SCRUB), Some("1"));
        assert!(!format!("{planned:?}").contains(CANARY));
        let (path, env, _remove_env) =
            plan_keyed_reopen(&config, "claude", &cwd, None, &claude_at, &keys).unwrap();
        assert_eq!(path, "C:/tools/claude.exe");
        assert_eq!(env.get("ANTHROPIC_AUTH_TOKEN"), Some(CANARY));
        // Its endpoint is a custom one: cut off from Anthropic when it opens, and each time after.
        assert_eq!(planned.permission_mode, PermissionMode::Default);
        for opened in [&planned.env, &env] {
            assert_eq!(opened.get("ANTHROPIC_API_KEY"), Some(""));
            assert_eq!(opened.get("DISABLE_TELEMETRY"), Some("1"));
        }
        // The model picked for the chat is still the one every request asks for.
        assert_eq!(env.get("ANTHROPIC_DEFAULT_FABLE_MODEL"), None);
        let (_, env, _) =
            plan_keyed_reopen(&config, "claude", &cwd, Some("picked"), &claude_at, &keys).unwrap();
        for pin in [
            "ANTHROPIC_DEFAULT_FABLE_MODEL",
            "ANTHROPIC_DEFAULT_HAIKU_MODEL",
            "CLAUDE_CODE_SUBAGENT_MODEL",
        ] {
            assert_eq!(env.get(pin), Some("picked"), "{pin}");
        }

        // A network profile that lost its address since does not reopen: it would go to Anthropic.
        config.profiles[0].provider = Some("network".into());
        assert!(plan_keyed_reopen(&config, "claude", &cwd, None, &claude_at, &keys).is_ok());
        for lost in [None, Some(""), Some(" ")] {
            config.profiles[0].env =
                lost.map(|url| [("ANTHROPIC_BASE_URL".to_owned(), url.to_owned())].into());
            let err =
                plan_keyed_reopen(&config, "claude", &cwd, None, &claude_at, &keys).unwrap_err();
            assert!(err.contains("without an ANTHROPIC_BASE_URL"), "{err}");
        }

        // A profile that no longer holds a key does not reopen as a keyed chat.
        config.profiles[0].secret_env = None;
        assert!(plan_keyed_reopen(&config, "claude", &cwd, None, &claude_at, &keys).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// MODEL PROVIDERS: a chat on a local server has nothing to reach Anthropic with, and does not
    /// open in the mode that needs Anthropic's classifier.
    #[test]
    fn a_local_chat_is_planned_cut_off_from_anthropic_and_never_in_auto() {
        let dir = tmp_dir("local-provider");
        let cwd = dir.to_string_lossy().replace('\\', "/");
        let mut config = AppConfig::default();
        config.profiles[0].provider = Some("lmstudio".into());
        config.profiles[0].env = Some(
            [
                ("ANTHROPIC_BASE_URL", "http://localhost:1234"),
                ("ANTHROPIC_AUTH_TOKEN", "lmstudio"),
                ("ANTHROPIC_MODEL", "saved"),
                ("ANTHROPIC_DEFAULT_HAIKU_MODEL", "small"),
            ]
            .map(|(k, v)| (k.to_owned(), v.to_owned()))
            .into(),
        );
        let mut picked = args(&cwd);
        picked.model = Some(" picked ".into());
        let planned = plan_open(&config, picked, &claude_at, &no_keys()).unwrap();
        assert!(!planned.keyed);
        assert!(planned.lean_context);
        assert_eq!(planned.permission_mode, PermissionMode::Default);
        assert_eq!(planned.model.as_deref(), Some("picked"));
        assert_eq!(
            planned.env,
            BTreeMap::from(
                [
                    ("ANTHROPIC_BASE_URL", "http://localhost:1234"),
                    ("ANTHROPIC_AUTH_TOKEN", "lmstudio"),
                    ("ANTHROPIC_MODEL", "saved"),
                    ("ANTHROPIC_API_KEY", ""),
                    ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"),
                    ("DISABLE_TELEMETRY", "1"),
                    ("DISABLE_ERROR_REPORTING", "1"),
                    ("CLAUDE_CODE_ATTRIBUTION_HEADER", "0"),
                    ("ANTHROPIC_DEFAULT_FABLE_MODEL", "picked"),
                    ("ANTHROPIC_DEFAULT_OPUS_MODEL", "picked"),
                    ("ANTHROPIC_DEFAULT_SONNET_MODEL", "picked"),
                    ("ANTHROPIC_DEFAULT_HAIKU_MODEL", "small"),
                    ("CLAUDE_CODE_SUBAGENT_MODEL", "picked"),
                ]
                .map(|(k, v)| (k.to_owned(), v.to_owned()))
            )
            .into()
        );
        let removed = |name: &str| planned.remove_env.iter().any(|n| n == name);
        for name in ["ANTHROPIC_API_KEY", "CLAUDE_CODE_API_BASE_URL"] {
            assert!(removed(name), "{name}");
        }
        for own in ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"] {
            assert!(!removed(own), "{own}");
        }

        // Any other mode is opened as asked; and so is Auto where the classifier can be reached.
        for mode in [
            PermissionMode::Plan,
            PermissionMode::Default,
            PermissionMode::AcceptEdits,
        ] {
            let mut asked = args(&cwd);
            asked.permission_mode = mode;
            let planned = plan_open(&config, asked, &claude_at, &no_keys()).unwrap();
            assert_eq!(planned.permission_mode, mode);
        }
        config.profiles[0].provider = None;
        config.profiles[0].env = None;
        let hosted = plan_open(&config, args(&cwd), &claude_at, &no_keys()).unwrap();
        assert_eq!(hosted.permission_mode, PermissionMode::Auto);
        assert!(hosted.env.is_empty() && hosted.remove_env.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A local profile that asks for the helper's own loop gets it, with everything a local chat has
    /// and no Claude Code; one that is not local, or does not ask, does not.
    #[test]
    fn a_local_native_chat_is_planned_isolated_and_without_claude_code() {
        use crate::providers::{FakeKeyStore, KeyRef, KeyStore, Secret};
        fn no_claude(_: &LaunchProfile, _: &Path) -> Result<PathBuf, String> {
            Err("`claude` was not found on PATH.".into())
        }
        let env = |pairs: &[(&str, &str)]| -> Option<std::collections::HashMap<String, String>> {
            let own = |(k, v): &(&str, &str)| ((*k).to_owned(), (*v).to_owned());
            Some(pairs.iter().map(own).collect())
        };
        let native = ("VANTAGE_LOCAL_ADAPTER", "local-native");
        let dir = tmp_dir("local-native");
        let cwd = dir.to_string_lossy().replace('\\', "/");
        let mut config = AppConfig::default();
        config.profiles[0].provider = Some("lmstudio".into());
        config.profiles[0].env = env(&[native, ("ANTHROPIC_MODEL", "saved")]);
        let planned = plan_open(&config, args(&cwd), &no_claude, &no_keys()).unwrap();
        assert_eq!(planned.adapter, AdapterKind::LocalNative);
        assert_eq!(planned.claude_path, "");
        assert!(planned.args.is_empty());
        assert!(planned.lean_context);
        assert_eq!(planned.permission_mode, PermissionMode::Default);
        assert_eq!(
            planned.env.get("ANTHROPIC_BASE_URL"),
            Some("http://localhost:1234")
        );
        assert_eq!(planned.env.get("ANTHROPIC_API_KEY"), Some(""));
        assert_eq!(planned.env.get("DISABLE_TELEMETRY"), Some("1"));
        assert!(planned.remove_env.iter().any(|n| n == "ANTHROPIC_API_KEY"));

        // By its source alone, and then too only with an address and without other arguments.
        config.profiles[0].source = Some("local-native".into());
        config.profiles[0].env = None;
        let planned = plan_open(&config, args(&cwd), &no_claude, &no_keys()).unwrap();
        assert_eq!(planned.adapter, AdapterKind::LocalNative);
        assert!(planned.lean_context);
        assert_eq!(planned.permission_mode, PermissionMode::Default);
        assert_eq!(planned.env.get("DISABLE_TELEMETRY"), Some("1"));
        config.profiles[0].provider = None;
        let err = plan_open(&config, args(&cwd), &no_claude, &no_keys()).unwrap_err();
        assert!(err.contains("without an ANTHROPIC_BASE_URL"), "{err}");
        config.profiles[0].provider = Some("lmstudio".into());
        config.profiles[0].new_args = vec!["--dangerously-skip-permissions".into()];
        assert!(plan_open(&config, args(&cwd), &no_claude, &no_keys()).is_err());

        // Any other value, or a profile on its own login, stays with Claude Code.
        config.profiles[0] = claude_profile();
        for (provider, value) in [
            (Some("lmstudio"), "claude"),
            (Some("lmstudio"), ""),
            (None, "local-native"),
        ] {
            config.profiles[0].provider = provider.map(str::to_owned);
            config.profiles[0].env = env(&[("VANTAGE_LOCAL_ADAPTER", value)]);
            let planned = plan_open(&config, args(&cwd), &claude_at, &no_keys()).unwrap();
            assert_eq!(planned.adapter, AdapterKind::Claude, "{provider:?} {value}");
            assert_eq!(planned.claude_path, "C:/tools/claude.exe");
        }

        // A server with a key: also each time the chat reopens.
        config.profiles[0].provider = Some("lmstudio".into());
        config.profiles[0].env = env(&[native]);
        let key = KeyRef {
            keychain: "k1".into(),
        };
        config.profiles[0].secret_env = Some([("ANTHROPIC_AUTH_TOKEN".to_owned(), key)].into());
        let keys = FakeKeyStore::default();
        keys.set("k1", &Secret::new("FAKE-local-token".into()))
            .unwrap();
        let planned = plan_open(&config, args(&cwd), &no_claude, &keys).unwrap();
        assert!(planned.keyed);
        assert_eq!(planned.adapter, AdapterKind::LocalNative);
        let (path, reopened, _) =
            plan_keyed_reopen(&config, "claude", &cwd, None, &no_claude, &keys).unwrap();
        assert_eq!(path, "");
        assert_eq!(
            reopened.get("ANTHROPIC_AUTH_TOKEN"),
            Some("FAKE-local-token")
        );

        // The helper reads the address by one spelling: another one must not send it elsewhere.
        if cfg!(windows) {
            config.profiles[0].secret_env = None;
            config.profiles[0].env = env(&[native, ("Anthropic_Base_Url", "http://127.0.0.1:9")]);
            let planned = plan_open(&config, args(&cwd), &no_claude, &no_keys()).unwrap();
            assert_eq!(
                planned.env.get("ANTHROPIC_BASE_URL"),
                Some("http://127.0.0.1:9")
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn chat_args_drops_the_session_arguments_and_refuses_any_other() {
        assert_eq!(chat_args(&claude_profile()), Ok(()));
        let mut profile = claude_profile();
        profile.new_args = ["--model", "opus", "--session-id", "{sessionId}"]
            .map(str::to_owned)
            .to_vec();
        let err = chat_args(&profile).unwrap_err();
        assert!(err.contains("--model"), "{err}");
        let mut profile = claude_profile();
        profile.resume_args = Some(
            ["--resume", "{sessionId}", "--dangerously-skip-permissions"]
                .map(str::to_owned)
                .to_vec(),
        );
        let err = chat_args(&profile).unwrap_err();
        assert!(err.contains("--dangerously-skip-permissions"), "{err}");
        // A profile that refuses is no chat.
        let dir = tmp_dir("args");
        let cwd = dir.to_string_lossy().replace('\\', "/");
        let mut config = AppConfig::default();
        config.profiles[0] = profile;
        assert!(plan_open(&config, args(&cwd), &claude_at, &no_keys()).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn antigravity_profile_plans_as_acp_with_model() {
        let dir = tmp_dir("ag");
        let cwd = dir.to_string_lossy().replace('\\', "/");
        let mut config = AppConfig::default();
        config.profiles.push(LaunchProfile {
            id: "antigravity".into(),
            label: "Antigravity (Neon)".into(),
            program: "agy".into(),
            new_args: vec!["--model".into(), "gemini-4-neon-high".into()],
            resume_args: Some(vec!["--conversation".into(), "{sessionId}".into()]),
            source: Some(ANTIGRAVITY.into()),
            ..Default::default()
        });
        let mut req = args(&cwd);
        req.profile_id = "antigravity".into();
        req.resume = false;
        let planned = plan_open(
            &config,
            req.clone(),
            &|_, _| Ok(PathBuf::from("C:/tools/agy.exe")),
            &no_keys(),
        )
        .unwrap();
        assert_eq!(planned.adapter, AdapterKind::Acp);
        assert_eq!(planned.args, vec!["acp", "--stdio"]);
        assert_eq!(planned.model.as_deref(), Some("gemini-4-neon-high"));

        // Explicit model overrides profile default.
        req.model = Some("gemini-4-neon-xhigh".into());
        let planned2 = plan_open(
            &config,
            req,
            &|_, _| Ok(PathBuf::from("C:/tools/agy.exe")),
            &no_keys(),
        )
        .unwrap();
        assert_eq!(planned2.model.as_deref(), Some("gemini-4-neon-xhigh"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_npm_shim_is_followed_to_the_program_it_runs() {
        let dir = tmp_dir("shim");
        let bin = dir
            .join("node_modules")
            .join("@anthropic-ai")
            .join("claude-code")
            .join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("claude.exe"), b"").unwrap();
        let shim = dir.join("claude.cmd");
        std::fs::write(
            &shim,
            "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\n\
             SETLOCAL\r\nCALL :find_dp0\r\n\
             \"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe\"   %*\r\n",
        )
        .unwrap();
        assert_eq!(follow_cmd_shim(&shim), Some(bin.join("claude.exe")));

        // The older kind runs `node` on a `cli.js`: that is what is wanted.
        std::fs::write(bin.join("cli.js"), b"").unwrap();
        std::fs::write(
            &shim,
            "IF EXIST \"%dp0%\\node.exe\" (\r\n  SET \"_prog=%dp0%\\node.exe\"\r\n) ELSE (\r\n  \
             SET \"_prog=node\"\r\n)\r\n\
             endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \
             \"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\cli.js\" %*\r\n",
        )
        .unwrap();
        assert_eq!(follow_cmd_shim(&shim), Some(bin.join("cli.js")));

        // One whose program is not there, or that names none, leads nowhere.
        std::fs::write(&shim, "\"%dp0%\\node_modules\\gone\\cli.js\" %*\r\n").unwrap();
        assert_eq!(follow_cmd_shim(&shim), None);
        std::fs::write(&shim, "@echo off\r\nclaude-real %*\r\n").unwrap();
        assert_eq!(follow_cmd_shim(&shim), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn claude_on_path_is_found_through_its_shim() {
        let dir = tmp_dir("path");
        let bin = dir.join("node_modules").join("x").join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("claude.exe"), b"").unwrap();
        std::fs::write(
            dir.join("claude.cmd"),
            "\"%dp0%\\node_modules\\x\\bin\\claude.exe\" %*\r\n",
        )
        .unwrap();
        let mut profile = claude_profile();
        profile.env = Some(
            [
                ("PATH".to_owned(), dir.to_string_lossy().into_owned()),
                ("PATHEXT".to_owned(), ".EXE;.CMD".to_owned()),
            ]
            .into(),
        );
        assert_eq!(find_claude(&profile, &dir), Ok(bin.join("claude.exe")));
        profile.program = "surely-not-a-program-here".into();
        assert!(find_claude(&profile, &dir).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn benchmark_channels_are_isolated_from_webview_commands_events_and_remote() {
        assert!(reject_benchmark_channel("benchmark-run-1")
            .unwrap_err()
            .contains("benchmark"));
        assert!(reject_benchmark_channel("c1").is_ok());
        assert!(!should_emit_chat_event("benchmark-run-1"));
        assert!(should_emit_chat_event("c1"));

        let (chats, _) = counting();
        let config = AppConfig::default();
        let dir = tmp_dir("bench-isolation");
        let cwd = dir.to_string_lossy().replace('\\', "/");

        open_chat(&chats, &config, args(&cwd), &claude_at, &no_keys()).unwrap();
        let mut bench_args = args(&cwd);
        bench_args.channel_id = "benchmark-run-1".into();
        open_chat(&chats, &config, bench_args, &claude_at, &no_keys()).unwrap();

        assert_eq!(chats.list().len(), 2);
        let tab_ids: Vec<String> = tabs_chats(chats.list())
            .into_iter()
            .map(|c| c.channel_id)
            .collect();
        assert_eq!(tab_ids, vec!["c1"]);
        let remote_ids: Vec<String> = chats
            .remote_list()
            .into_iter()
            .map(|c| c.channel_id)
            .collect();
        assert_eq!(remote_ids, vec!["c1"]);
        assert!(chats.remote_channel("benchmark-run-1").is_none());
        assert!(chats.remote_channel("c1").is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
