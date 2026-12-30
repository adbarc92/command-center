//! MODEL PROVIDERS: the keys a launch profile gives an agent, and how a profile that holds one
//! starts. Design: `docs/superpowers/specs/model-providers-design.md`.
//!
//! Vantage never sends a provider a prompt or a key; it only starts agents. (It asks a local server
//! what it runs: [`local_endpoint_health`], `agents::local_endpoint_models`.) A provider takes
//! effect through the environment a profile gives the agent. Three rules keep a key where the
//! operator put it:
//!
//! - **Keys live in the operating system's credential store**, written and read only here.
//!   `config.json` holds a reference per variable (`secretEnv`), never a value.
//! - **The webview never reads a key back.** It sends one once, when the operator types it
//!   ([`provider_key_set`]); nothing returns one.
//! - **A profile that holds a key runs what is saved in it.** Its program, arguments and
//!   environment come from the saved profile, not from the request ([`keyed_terminal`],
//!   [`keyed_chat_secrets`]), and change only after a native confirmation ([`profile_keyed_set`]).
//!   `config_set` keeps them as saved ([`keep_keyed_fields`]).
//!
//! Only Claude Code profiles may hold a key: `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` keeps it from the
//! agent's own commands, and no such setting is known for the other agents.
//!
//! A Claude Code profile on a local or custom endpoint ([`is_local_or_custom_endpoint`]) starts cut
//! off from Anthropic, keyed or not: inherited variables that outrank its address are removed, and
//! what Claude Code sends to Anthropic by itself is turned off ([`isolate_local`]).

use std::collections::BTreeMap;
use std::fmt;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};
use zeroize::Zeroizing;

use crate::agent_host::protocol::LOCAL_NATIVE;
use crate::agents::{ask_endpoint, endpoint_url, AskError, MODELS_PATH};
use crate::config::{self, AppConfig, ConfigStore, LaunchProfile};

/// Claude Code's switch that strips credentials from the commands, hooks and MCP servers the
/// agent starts. Every keyed start gets it, over any saved value.
pub const SCRUB: &str = "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB";
/// The longest prompt a keyed terminal passes as its trailing argument.
pub const PROMPT_MAX_CHARS: usize = 16_000;
/// The Windows Credential Manager's limit on a generic credential's blob.
#[cfg(windows)]
const KEY_MAX_BYTES: usize = 2_560;

/// Inherited variables that would outrank a profile's key or send it to another address, removed
/// from a keyed start unless the profile sets them itself. Any `CLAUDE_CODE_USE_*` too.
const OUTRANKING: [&str; 13] = [
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_BEDROCK_BASE_URL",
    "ANTHROPIC_VERTEX_BASE_URL",
    "ANTHROPIC_FOUNDRY_BASE_URL",
    "ANTHROPIC_BEDROCK_MANTLE_BASE_URL",
    "ANTHROPIC_AWS_BASE_URL",
    "ANTHROPIC_GOOGLE_CLOUD_BASE_URL",
    // Read by Claude Code beside ANTHROPIC_BASE_URL.
    "CLAUDE_CODE_API_BASE_URL",
    // Named unconditionally so a session daemon older than this process also strips cloud selectors.
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
];
const OUTRANKING_PREFIX: &str = "CLAUDE_CODE_USE_";

/// What keeps a start on a local or custom endpoint from calling Anthropic beside its requests to
/// the model: no key, and none of Claude Code's own traffic. The same as `LOCAL_ISOLATION` in
/// `providers.ts`.
const LOCAL_ISOLATION: [(&str, &str); 5] = [
    ("ANTHROPIC_API_KEY", ""),
    ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"),
    ("DISABLE_TELEMETRY", "1"),
    ("DISABLE_ERROR_REPORTING", "1"),
    ("CLAUDE_CODE_ATTRIBUTION_HEADER", "0"),
];
/// The other variables Claude Code takes a model from: unset, it asks the endpoint for Anthropic's.
const MODEL_PINS: [&str; 5] = [
    "ANTHROPIC_DEFAULT_FABLE_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "CLAUDE_CODE_SUBAGENT_MODEL",
];

// ---------------------------------------------------------------------------------------------
// Types that hold keys
// ---------------------------------------------------------------------------------------------

/// What `config.json` holds in place of a key: where the key is.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KeyRef {
    /// The credential store entry, made by Rust.
    pub keychain: String,
}

/// A key, or a value the operator typed. Never printed: its `Debug` is `<redacted>`. Overwritten
/// in memory when dropped.
pub struct Secret(Zeroizing<String>);

impl Secret {
    pub fn new(value: String) -> Self {
        Secret(Zeroizing::new(value))
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<redacted>")
    }
}

impl<'de> Deserialize<'de> for Secret {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer).map(Secret::new)
    }
}

// Kept with the terminal host, which a keyed start passes them to (the app's, or the daemon's).
pub use sessiond::secrets::{LaunchSecrets, RedactedEnv};

// ---------------------------------------------------------------------------------------------
// The credential store
// ---------------------------------------------------------------------------------------------

/// Where keys are kept. A trait, so tests use an in-memory store and never the real one.
pub trait KeyStore: Send + Sync {
    fn set(&self, id: &str, value: &Secret) -> Result<(), String>;
    fn get(&self, id: &str) -> Result<Option<Secret>, String>;
    /// Removing an entry that is not there is not an error.
    fn delete(&self, id: &str) -> Result<(), String>;
    /// The store's name, for the settings form: "Windows Credential Manager".
    fn name(&self) -> &'static str;
}

/// Asks the operator to confirm a change that decides where a key goes. A trait, so tests answer.
pub trait Confirm: Send + Sync {
    fn confirm(&self, title: &str, message: &str) -> bool;
}

/// The app's key store and confirmation, managed by Tauri.
pub struct Providers {
    pub keys: Arc<dyn KeyStore>,
    pub confirm: Box<dyn Confirm>,
}

/// The operating system's credential store, its entries named after the app's identifier so a
/// test build never touches the daily copy's keys.
pub struct OsKeyStore {
    service: String,
}

impl OsKeyStore {
    pub fn new(identifier: &str) -> Self {
        OsKeyStore {
            service: format!("{identifier}.provider-key"),
        }
    }
}

#[cfg(windows)]
mod os_store {
    use super::{OsKeyStore, Secret, KEY_MAX_BYTES};
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_FOUND};
    use windows_sys::Win32::Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE,
        CRED_TYPE_GENERIC,
    };
    use zeroize::Zeroizing;

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    impl OsKeyStore {
        fn target(&self, id: &str) -> Vec<u16> {
            wide(&format!("{}/{id}", self.service))
        }
    }

    impl super::KeyStore for OsKeyStore {
        fn set(&self, id: &str, value: &Secret) -> Result<(), String> {
            let mut blob = Zeroizing::new(value.expose().as_bytes().to_vec());
            if blob.len() > KEY_MAX_BYTES {
                return Err(format!(
                    "The key is longer than the {KEY_MAX_BYTES} bytes Windows can keep."
                ));
            }
            let mut target = self.target(id);
            // SAFETY: every pointer is to a live buffer for the length given; the system copies them.
            let ok = unsafe {
                let credential = CREDENTIALW {
                    Flags: 0,
                    Type: CRED_TYPE_GENERIC,
                    TargetName: target.as_mut_ptr(),
                    Comment: std::ptr::null_mut(),
                    LastWritten: std::mem::zeroed(),
                    CredentialBlobSize: blob.len() as u32,
                    CredentialBlob: blob.as_mut_ptr(),
                    // On this computer only: not roamed with the profile.
                    Persist: CRED_PERSIST_LOCAL_MACHINE,
                    AttributeCount: 0,
                    Attributes: std::ptr::null_mut(),
                    TargetAlias: std::ptr::null_mut(),
                    UserName: std::ptr::null_mut(),
                };
                CredWriteW(&credential, 0)
            };
            if ok == 0 {
                let code = unsafe { GetLastError() };
                return Err(format!(
                    "Windows Credential Manager refused the key {id} (error {code})."
                ));
            }
            Ok(())
        }

        fn get(&self, id: &str) -> Result<Option<Secret>, String> {
            let target = self.target(id);
            let mut found: *mut CREDENTIALW = std::ptr::null_mut();
            // SAFETY: `found` is freed with CredFree below, and read only while it lives.
            unsafe {
                if CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut found) == 0 {
                    let code = GetLastError();
                    if code == ERROR_NOT_FOUND {
                        return Ok(None);
                    }
                    return Err(format!(
                        "Windows Credential Manager could not read the key {id} (error {code})."
                    ));
                }
                let credential = &*found;
                let size = credential.CredentialBlobSize as usize;
                // An empty credential has no blob at all.
                let bytes = if size == 0 || credential.CredentialBlob.is_null() {
                    Vec::new()
                } else {
                    let blob = std::slice::from_raw_parts_mut(credential.CredentialBlob, size);
                    let bytes = blob.to_vec();
                    // Not a copy the system keeps: wiped before it is freed.
                    zeroize::Zeroize::zeroize(blob);
                    bytes
                };
                CredFree(found as *const _);
                match String::from_utf8(bytes) {
                    Ok(text) => Ok(Some(Secret::new(text))),
                    Err(e) => {
                        let mut bytes = e.into_bytes();
                        zeroize::Zeroize::zeroize(&mut bytes);
                        Err(format!("The key {id} is not text."))
                    }
                }
            }
        }

        fn delete(&self, id: &str) -> Result<(), String> {
            let target = self.target(id);
            // SAFETY: a live, NUL-terminated name.
            unsafe {
                if CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) == 0 {
                    let code = GetLastError();
                    if code != ERROR_NOT_FOUND {
                        return Err(format!(
                            "Windows Credential Manager could not remove the key {id} (error {code})."
                        ));
                    }
                }
            }
            Ok(())
        }

        fn name(&self) -> &'static str {
            "Windows Credential Manager"
        }
    }
}

#[cfg(unix)]
mod os_store {
    use super::{OsKeyStore, Secret};

    const NAME: &str = if cfg!(target_os = "macos") {
        "the macOS Keychain"
    } else {
        "the Secret Service"
    };

    impl OsKeyStore {
        fn entry(&self, id: &str) -> Result<keyring::Entry, String> {
            keyring::Entry::new(&self.service, id)
                .map_err(|e| format!("{NAME} is not available: {e}"))
        }
    }

    impl super::KeyStore for OsKeyStore {
        fn set(&self, id: &str, value: &Secret) -> Result<(), String> {
            self.entry(id)?
                .set_password(value.expose())
                .map_err(|e| format!("{NAME} refused the key {id}: {e}"))
        }

        fn get(&self, id: &str) -> Result<Option<Secret>, String> {
            match self.entry(id)?.get_password() {
                Ok(value) => Ok(Some(Secret::new(value))),
                Err(keyring::Error::NoEntry) => Ok(None),
                Err(e) => Err(format!("{NAME} could not read the key {id}: {e}")),
            }
        }

        fn delete(&self, id: &str) -> Result<(), String> {
            match self.entry(id)?.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(e) => Err(format!("{NAME} could not remove the key {id}: {e}")),
            }
        }

        fn name(&self) -> &'static str {
            NAME
        }
    }
}

/// The native confirmation, shown by Rust: a script in the window cannot answer it.
pub struct DialogConfirm {
    pub app: AppHandle,
    /// What the button that agrees says: "Save", "Start benchmark".
    pub ok_label: &'static str,
}

impl Confirm for DialogConfirm {
    fn confirm(&self, title: &str, message: &str) -> bool {
        use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
        let mut dialog = self
            .app
            .dialog()
            .message(message)
            .title(title)
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                self.ok_label.to_owned(),
                "Cancel".to_owned(),
            ));
        if let Some(window) = self
            .app
            .get_webview_window(&crate::recovery::main_window(&self.app))
        {
            dialog = dialog.parent(&window);
        }
        dialog.blocking_show()
    }
}

/// The app's providers: the OS store named after the app's identifier, and native dialogs.
pub fn manage(app: &AppHandle) -> Arc<Providers> {
    Arc::new(Providers {
        keys: Arc::new(OsKeyStore::new(&app.config().identifier)),
        confirm: Box::new(DialogConfirm {
            app: app.clone(),
            ok_label: "Save",
        }),
    })
}

// ---------------------------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------------------------

/// True when the profile holds a key reference.
pub fn is_keyed(profile: &LaunchProfile) -> bool {
    profile.secret_env.as_ref().is_some_and(|s| !s.is_empty())
}

/// True when `program` is Claude Code by its file name, as `isClaudeProgram` in `handoffs.ts`.
pub fn is_claude_program(program: &str) -> bool {
    let name = program.rsplit(['/', '\\']).next().unwrap_or("");
    let lower = name.to_ascii_lowercase();
    [
        "claude",
        "claude.exe",
        "claude.cmd",
        "claude.bat",
        "claude.ps1",
    ]
    .contains(&lower.as_str())
}

/// Only Claude Code profiles may hold a key.
pub fn may_hold_keys(profile: &LaunchProfile) -> Result<(), String> {
    // A bare name is found on PATH, an absolute path is itself; a relative path would be found
    // in whatever folder a session is started in, which the window chooses.
    let bare = !profile.program.contains(['/', '\\']);
    let fixed = bare || Path::new(&profile.program).is_absolute();
    if profile.source.as_deref() != Some(crate::sessions::CLAUDE_CODE)
        || !is_claude_program(&profile.program)
        || !fixed
    {
        return Err(format!(
            "Only a Claude Code profile can hold a key, and {} is not one.",
            profile.label
        ));
    }
    Ok(())
}

/// True when a variable's name says it holds a secret: what the settings form keeps out of the
/// plain variables, and the only names a key can be saved under.
pub fn looks_secret(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    ["_API_KEY", "_TOKEN", "_SECRET", "_KEY"]
        .iter()
        .any(|end| upper.ends_with(end))
        || upper == "AWS_SECRET_ACCESS_KEY"
}

fn same_name(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

fn outranks(name: &str) -> bool {
    OUTRANKING.iter().any(|o| same_name(o, name))
        || name
            .get(..OUTRANKING_PREFIX.len())
            .is_some_and(|p| same_name(p, OUTRANKING_PREFIX))
}

/// The profile's own values for the plain variable `name`: on Windows it can be there in more than
/// one case.
fn plain_values<'a>(
    profile: &'a LaunchProfile,
    name: &'a str,
) -> impl Iterator<Item = &'a str> + 'a {
    profile
        .env
        .iter()
        .flatten()
        .filter(move |(k, _)| same_name(k, name))
        .map(|(_, v)| v.as_str())
}

/// True when the profile sets `name` itself, as a plain variable or as a key.
fn sets(profile: &LaunchProfile, name: &str) -> bool {
    plain_values(profile, name).next().is_some()
        || profile
            .secret_env
            .iter()
            .flatten()
            .any(|(k, _)| same_name(k, name))
}

/// The inherited variables a keyed start removes: those that outrank its key or would send it
/// elsewhere, unless the profile sets them itself. Names as inherited.
pub fn to_remove(
    profile: &LaunchProfile,
    inherited: impl IntoIterator<Item = String>,
) -> Vec<String> {
    let mut names: Vec<String> = inherited
        .into_iter()
        .filter(|name| outranks(name) && !sets(profile, name))
        .collect();
    names.sort();
    names.dedup();
    names
}

fn inherited_names() -> Vec<String> {
    std::env::vars_os()
        .filter_map(|(k, _)| k.into_string().ok())
        .collect()
}

/// True when the profile points its agent at a server of the operator's: a local or local-network
/// preset, or an `ANTHROPIC_BASE_URL` of its own.
pub fn is_local_or_custom_endpoint(profile: &LaunchProfile) -> bool {
    matches!(
        profile.provider.as_deref(),
        Some("lmstudio" | "ollama" | "network")
    ) || plain_values(profile, "ANTHROPIC_BASE_URL").any(|url| !url.trim().is_empty())
}

/// The profile variable that chooses the helper's own agent loop, with the value [`LOCAL_NATIVE`].
pub const LOCAL_ADAPTER: &str = "VANTAGE_LOCAL_ADAPTER";

/// True when the profile's chats run in the helper's own agent loop and not in Claude Code: by its
/// source, or by [`LOCAL_ADAPTER`] on a Claude Code profile with a local or custom endpoint. The
/// helper refuses an endpoint that is not on this machine.
pub fn uses_local_native(profile: &LaunchProfile) -> bool {
    match profile.source.as_deref() {
        Some(LOCAL_NATIVE) => true,
        Some(crate::sessions::CLAUDE_CODE) => {
            is_local_or_custom_endpoint(profile)
                && plain_values(profile, LOCAL_ADAPTER).any(|v| v.trim() == LOCAL_NATIVE)
        }
        _ => false,
    }
}

/// The helper's own loop reads these names as they are spelled here. On Windows a profile can have
/// one in another case, which only a child process would take for the same variable.
pub fn spell_out_local_native(profile: &LaunchProfile, env: &mut RedactedEnv) {
    for name in [
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_MODEL",
    ] {
        if env.get(name).is_none() {
            if let Some(value) = plain_values(profile, name).next() {
                env.insert(name, value);
            }
        }
    }
}

/// True when a start of the profile is cut off from Anthropic: it runs the helper's own loop, or
/// Claude Code, by its source or its program's name, on a local or custom endpoint.
fn is_isolated(profile: &LaunchProfile) -> bool {
    if uses_local_native(profile) {
        return true;
    }
    (profile.source.as_deref() == Some(crate::sessions::CLAUDE_CODE)
        || is_claude_program(&profile.program))
        && is_local_or_custom_endpoint(profile)
}

/// Ensures a local/custom-endpoint Claude Code profile has a reachable endpoint before launch:
/// `lmstudio` and `ollama` have well-known defaults supplied by [`isolate_local`], while `network`
/// requires an explicit `ANTHROPIC_BASE_URL` so Claude Code can never fall back to Anthropic's cloud.
pub fn check_local_endpoint(profile: &LaunchProfile) -> Result<(), String> {
    if !is_isolated(profile) {
        return Ok(());
    }
    let has_url = plain_values(profile, "ANTHROPIC_BASE_URL").any(|u| !u.trim().is_empty());
    if has_url || matches!(profile.provider.as_deref(), Some("lmstudio" | "ollama")) {
        return Ok(());
    }
    Err(format!(
        "{} is configured as a local/network provider without an ANTHROPIC_BASE_URL. Set the server address in Settings before starting.",
        profile.label
    ))
}

/// Adds to `env`, what a start of the profile sets, the variables that cut it off from Anthropic
/// ([`LOCAL_ISOLATION`]), and has every model Claude Code asks for be the one it runs: `model`,
/// else the profile's `ANTHROPIC_MODEL`. What the profile sets itself stays as it is, but for a
/// blank `ANTHROPIC_BASE_URL`, which counts as unset. Adds nothing for a profile that is not
/// [`is_isolated`].
pub fn isolate_local(profile: &LaunchProfile, model: Option<&str>, env: &mut RedactedEnv) {
    if !is_isolated(profile) {
        return;
    }
    // A blank address is no address: Claude Code would take it as unset and go to Anthropic.
    let blank = |url: &str| url.trim().is_empty();
    if !sets(profile, "ANTHROPIC_BASE_URL")
        || plain_values(profile, "ANTHROPIC_BASE_URL").any(blank)
    {
        let default = match profile.provider.as_deref() {
            Some("lmstudio") => Some("http://localhost:1234"),
            Some("ollama") => Some("http://localhost:11434"),
            _ => None,
        };
        let own = plain_values(profile, "ANTHROPIC_BASE_URL").find(|url| !blank(url));
        if let Some(url) = own.or(default) {
            // On Windows a blank copy can be in `env` under the name in another case.
            let copies: Vec<String> = env
                .iter()
                .map(|(name, _)| name.clone())
                .filter(|name| same_name(name, "ANTHROPIC_BASE_URL"))
                .collect();
            for copy in copies {
                env.insert(copy, url);
            }
            env.insert("ANTHROPIC_BASE_URL", url);
        }
    }
    let model = model
        .into_iter()
        .chain(plain_values(profile, "ANTHROPIC_MODEL"))
        .map(str::trim)
        .find(|m| !m.is_empty());
    let pins = MODEL_PINS
        .into_iter()
        .filter_map(|name| Some((name, model?)));
    for (name, value) in LOCAL_ISOLATION.into_iter().chain(pins) {
        if !sets(profile, name) {
            env.insert(name, value);
        }
    }
}

/// What a start of a profile that is [`is_isolated`] and holds no key removes: [`OUTRANKING`] and
/// any inherited `CLAUDE_CODE_USE_*`, but for what the profile sets itself. The first are named
/// whether inherited here or not: a session daemon's environment can be older than this process's.
fn local_removals(
    profile: &LaunchProfile,
    inherited: impl IntoIterator<Item = String>,
) -> Vec<String> {
    if !is_isolated(profile) {
        return Vec::new();
    }
    let outranking = OUTRANKING.map(str::to_owned);
    to_remove(profile, inherited.into_iter().chain(outranking))
}

/// [`local_removals`] with this process's environment as the inherited one.
pub fn local_removals_here(profile: &LaunchProfile) -> Vec<String> {
    local_removals(profile, inherited_names())
}

/// What a terminal start of a profile that holds no key removes from its environment and sets in
/// it, last. `None` when it is not [`is_isolated`]: it starts as asked.
pub fn local_terminal_here(profile: &LaunchProfile) -> Option<LaunchSecrets> {
    is_isolated(profile).then(|| {
        let mut set = RedactedEnv::default();
        isolate_local(profile, None, &mut set);
        LaunchSecrets {
            remove: local_removals_here(profile),
            set,
        }
    })
}

/// The profile's keys, from the store. A reference that cannot be resolved stops the start:
/// Claude Code would quietly use the next credential in its order and bill another account.
fn resolve_keys(profile: &LaunchProfile, keys: &dyn KeyStore) -> Result<RedactedEnv, String> {
    let mut set = RedactedEnv::default();
    for (name, key) in profile.secret_env.iter().flatten() {
        match keys.get(&key.keychain)? {
            Some(value) => set.insert(name.clone(), value.expose()),
            None => {
                return Err(format!(
                "The key for {} ({name}) is not saved on this computer. Save it again in Settings.",
                profile.label
            ))
            }
        }
    }
    set.insert(SCRUB, "1");
    Ok(set)
}

/// What a keyed terminal start was asked, apart from the saved profile.
pub struct TerminalAsk<'a> {
    pub resume: bool,
    pub session_id: Option<&'a str>,
    pub cwd: &'a str,
    pub prompt: Option<&'a str>,
}

/// A keyed terminal: the saved profile's program, its arguments with the checked session id,
/// folder and prompt, its environment, and the keys with what they replace.
pub struct KeyedTerminal {
    pub program: String,
    pub args: Vec<String>,
    pub env: std::collections::HashMap<String, String>,
    pub secrets: LaunchSecrets,
}

/// The start of a keyed profile in a terminal, everything from the saved profile.
pub fn keyed_terminal(
    profile: &LaunchProfile,
    ask: &TerminalAsk,
    keys: &dyn KeyStore,
    inherited: impl IntoIterator<Item = String>,
) -> Result<KeyedTerminal, String> {
    may_hold_keys(profile)?;
    let template = if ask.resume {
        profile
            .resume_args
            .as_ref()
            .ok_or_else(|| format!("{} cannot resume a session.", profile.label))?
    } else {
        &profile.new_args
    };
    // A folder is substituted into arguments: never one that reads as an option.
    if ask.cwd.starts_with('-') {
        return Err(format!(
            "{:?} is not a folder a session can start in.",
            ask.cwd
        ));
    }
    let session_id = ask.session_id.unwrap_or("");
    if template.iter().any(|a| a.contains("{sessionId}"))
        && !crate::sessions::is_session_id(session_id)
    {
        return Err(format!("{session_id:?} is not a session id."));
    }
    let mut args: Vec<String> = template
        .iter()
        .map(|a| {
            a.replace("{sessionId}", session_id)
                .replace("{cwd}", ask.cwd)
        })
        .collect();
    // Remote Control spec: keyed Claude terminals must never auto-start Claude's own Remote Control.
    if profile.source.as_deref() == Some(crate::sessions::CLAUDE_CODE) {
        args.push("--settings".to_owned());
        args.push(r#"{"disableRemoteControl":true}"#.to_owned());
    }
    if let Some(prompt) = ask.prompt {
        if prompt.chars().count() > PROMPT_MAX_CHARS {
            return Err(format!(
                "The prompt is longer than {PROMPT_MAX_CHARS} characters."
            ));
        }
        // Text, never an option such as `--settings=…`.
        args.push(if prompt.starts_with('-') {
            format!(" {prompt}")
        } else {
            prompt.to_owned()
        });
    }
    let mut set = resolve_keys(profile, keys)?;
    isolate_local(profile, None, &mut set);
    Ok(KeyedTerminal {
        program: profile.program.clone(),
        args,
        env: profile.env.clone().unwrap_or_default(),
        secrets: LaunchSecrets {
            remove: to_remove(profile, inherited),
            set,
        },
    })
}

/// The environment and explicit removals a keyed chat is opened with: the profile's variables,
/// the keys and the scrub in `env`, and every inherited outranking variable the profile does not
/// set itself in `remove_env` (the helper deletes those from the child environment instead of
/// sending empty strings).
pub fn keyed_chat_secrets(
    profile: &LaunchProfile,
    keys: &dyn KeyStore,
    inherited: impl IntoIterator<Item = String>,
) -> Result<(RedactedEnv, Vec<String>), String> {
    may_hold_keys(profile)?;
    let inherited: Vec<String> = inherited.into_iter().collect();
    let remove_env = to_remove(profile, inherited.iter().cloned());
    let mut env = RedactedEnv::default();
    for (k, v) in profile.env.iter().flatten() {
        env.insert(k.clone(), v.clone());
    }
    let set = resolve_keys(profile, keys)?;
    for (k, v) in set.iter() {
        // On Windows a name in another case is the same variable: one value, the key's.
        let others: Vec<String> = env
            .iter()
            .map(|(name, _)| name.clone())
            .filter(|name| name != k && same_name(name, k))
            .collect();
        for other in others {
            env.insert(other, v.clone());
        }
        env.insert(k.clone(), v.clone());
    }
    // The helper lays these over its own environment, which keeps an inherited name in another
    // case beside ours: that copy gets our value too.
    let ours: Vec<(String, String)> = env.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    for name in inherited {
        if let Some((_, value)) = ours.iter().find(|(k, _)| *k != name && same_name(k, &name)) {
            if env.get(&name).is_none() {
                env.insert(name, value.clone());
            }
        }
    }
    Ok((env, remove_env))
}

/// [`keyed_chat_secrets`] with this process's environment as the inherited one.
pub fn keyed_chat_secrets_here(
    profile: &LaunchProfile,
    keys: &dyn KeyStore,
) -> Result<(RedactedEnv, Vec<String>), String> {
    keyed_chat_secrets(profile, keys, inherited_names())
}

/// [`keyed_terminal`] with this process's environment as the inherited one.
pub fn keyed_terminal_here(
    profile: &LaunchProfile,
    ask: &TerminalAsk,
    keys: &dyn KeyStore,
) -> Result<KeyedTerminal, String> {
    keyed_terminal(profile, ask, keys, inherited_names())
}

/// The settings in a folder's own Claude settings that can send a key elsewhere: an endpoint
/// override in its `env`, or an `apiKeyHelper`. Claude Code loads them for a session started there.
pub fn project_redirects(cwd: &Path) -> Vec<String> {
    let mut found = Vec::new();
    for file in ["settings.json", "settings.local.json"] {
        let Ok(text) = std::fs::read_to_string(cwd.join(".claude").join(file)) else {
            continue;
        };
        let Ok(settings) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };
        if settings.get("apiKeyHelper").is_some() {
            found.push(format!(".claude/{file}: apiKeyHelper"));
        }
        if let Some(env) = settings.get("env").and_then(|e| e.as_object()) {
            for name in env.keys().filter(|n| outranks(n)) {
                found.push(format!(".claude/{file}: {name}"));
            }
        }
    }
    found
}

/// Warns, in a native dialog that does not hold up the start, when the folder a keyed profile
/// starts in has Claude settings of its own that can send the key elsewhere.
pub fn warn_project_redirects(app: &AppHandle, profile: &LaunchProfile, cwd: &str) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
    let found = project_redirects(Path::new(cwd));
    if found.is_empty() {
        return;
    }
    let message = format!(
        "The folder {cwd} has Claude settings of its own that can send the key of “{}” to another address:\n\n{}\n\nClaude Code uses them in this session. If you did not put them there, end the session.",
        one_line(&profile.label, 80),
        found.join("\n")
    );
    app.dialog()
        .message(message)
        .title("This folder can redirect a key")
        .kind(MessageDialogKind::Warning)
        .show(|_| {});
}

/// What `config_set` saves of `incoming`, given what is `saved`: a keyed profile keeps its saved
/// program, arguments, environment, source and key references; an incoming `secretEnv` is
/// dropped everywhere else. Returns the key ids of keyed profiles that were deleted.
pub fn keep_keyed_fields(saved: &AppConfig, incoming: &mut AppConfig) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    for profile in &mut incoming.profiles {
        // A second profile under a keyed one's id gets no references.
        let first = seen.insert(profile.id.clone());
        match saved
            .profiles
            .iter()
            .find(|s| first && s.id == profile.id && is_keyed(s))
        {
            Some(kept) => {
                profile.program = kept.program.clone();
                profile.new_args = kept.new_args.clone();
                profile.resume_args = kept.resume_args.clone();
                profile.env = kept.env.clone();
                profile.source = kept.source.clone();
                profile.secret_env = kept.secret_env.clone();
            }
            None => profile.secret_env = None,
        }
    }
    saved
        .profiles
        .iter()
        .filter(|s| is_keyed(s) && !incoming.profiles.iter().any(|p| p.id == s.id))
        .flat_map(|s| {
            s.secret_env
                .iter()
                .flatten()
                .map(|(_, k)| k.keychain.clone())
        })
        .collect()
}

/// The program a profile runs, as the confirmation shows it: the full path, which a label cannot
/// fake, or the name when it cannot be found.
fn program_shown(profile: &LaunchProfile) -> String {
    use crate::pty::resolve::{find_program, is_launchable, SearchEnv};
    let var = |name: &str| {
        profile
            .env
            .iter()
            .flatten()
            .find(|(k, _)| same_name(k, name))
            .map(|(_, v)| v.clone())
            .or_else(|| std::env::var(name).ok())
    };
    let (path, pathext) = (var("PATH"), var("PATHEXT"));
    let home = var(if cfg!(windows) { "USERPROFILE" } else { "HOME" });
    let cwd = std::env::temp_dir();
    find_program(
        &profile.program,
        &SearchEnv {
            windows: cfg!(windows),
            path: path.as_deref(),
            pathext: pathext.as_deref(),
            home: home.as_deref(),
            system_dir: None,
            cwd: Path::new(&cwd),
            is_file: &is_launchable,
        },
    )
    .map(|p| p.to_string_lossy().into_owned())
    .unwrap_or_else(|| format!("{} (not found on PATH now)", profile.program))
}

/// `text` on one line, at most `max` characters: what the window wrote cannot add lines that
/// look like the confirmation's own.
pub fn one_line(text: &str, max: usize) -> String {
    let flat = flatten(text);
    if flat.chars().count() > max {
        format!("{}…", flat.chars().take(max).collect::<String>())
    } else {
        flat
    }
}

/// [`one_line`], cut in the middle: the end of a path or an address is what tells it apart.
pub fn one_line_middle(text: &str, max: usize) -> String {
    let flat: Vec<char> = flatten(text).chars().collect();
    if flat.len() <= max {
        return flat.into_iter().collect();
    }
    let head = max / 2;
    let tail = max - head;
    let mut out: String = flat[..head].iter().collect();
    out.push('…');
    out.extend(&flat[flat.len() - tail..]);
    out
}

/// Control characters as spaces, and invisible format characters (bidi overrides and isolates,
/// zero-width marks: Unicode's Cf) written out as `<U+202E>`, so text cannot reorder or hide
/// itself in a dialog.
fn flatten(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if c.is_control() {
            out.push(' ');
        } else if is_format_char(c) {
            out.push_str(&format!("<U+{:04X}>", c as u32));
        } else {
            out.push(c);
        }
    }
    out
}

/// Unicode's format characters (general category Cf).
fn is_format_char(c: char) -> bool {
    matches!(c as u32,
        0x00AD
        | 0x0600..=0x0605
        | 0x061C
        | 0x06DD
        | 0x070F
        | 0x0890..=0x0891
        | 0x08E2
        | 0x180E
        | 0x200B..=0x200F
        | 0x202A..=0x202E
        | 0x2060..=0x2064
        | 0x2066..=0x206F
        | 0xFEFF
        | 0xFFF9..=0xFFFB
        | 0x110BD
        | 0x110CD
        | 0x13430..=0x1343F
        | 0x1BCA0..=0x1BCA3
        | 0x1D173..=0x1D17A
        | 0xE0001
        | 0xE0020..=0xE007F)
}

/// The confirmation's text: what cannot be faked by a label.
pub fn confirmation_text(profile: &LaunchProfile, program: &str, change: &str) -> String {
    let program = one_line_middle(program, 300);
    let line = |args: &[String]| {
        args.iter()
            .map(|a| {
                if a.is_empty() || a.contains(char::is_whitespace) {
                    format!("{a:?}")
                } else {
                    a.clone()
                }
            })
            .collect::<Vec<_>>()
            .join(" ")
    };
    let mut text = format!(
        "{}\n\nProgram: {program}\nArguments: {}\n",
        flatten(change),
        one_line(&line(&profile.new_args), 400)
    );
    if let Some(resume) = &profile.resume_args {
        text.push_str(&format!(
            "Resume arguments: {}\n",
            one_line(&line(resume), 400)
        ));
    }
    let urls: Vec<String> = profile
        .env
        .iter()
        .flatten()
        .filter(|(k, _)| k.to_ascii_uppercase().ends_with("_BASE_URL"))
        .map(|(k, v)| one_line_middle(&format!("{k}={v}"), 300))
        .collect();
    if urls.is_empty() {
        text.push_str("Sends to: the provider's own address (no base URL set)\n");
    } else {
        text.push_str(&format!("Sends to: {}\n", urls.join(", ")));
    }
    let mut keyed: Vec<&String> = profile
        .secret_env
        .iter()
        .flatten()
        .map(|(k, _)| k)
        .collect();
    keyed.sort();
    if !keyed.is_empty() {
        let names: Vec<&str> = keyed.iter().map(|k| k.as_str()).collect();
        text.push_str(&format!("Variables that hold keys: {}\n", names.join(", ")));
    }
    let mut plain: Vec<String> = profile
        .env
        .iter()
        .flatten()
        .filter(|(k, _)| !k.to_ascii_uppercase().ends_with("_BASE_URL"))
        .map(|(k, v)| one_line(&format!("{k}={v}"), 200))
        .collect();
    plain.sort();
    if !plain.is_empty() {
        text.push_str(&format!("Other variables: {}\n", plain.join(", ")));
    }
    text.push_str("\nSave only if this is what you chose in Settings.");
    text
}

/// A new key id: never one a deleted profile used.
fn new_key_id(profile_id: &str, variable: &str) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    let profile: String = profile_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .take(64)
        .collect();
    format!("{profile}/{variable}/{nanos:x}{n:x}")
}

fn valid_variable(name: &str) -> Result<(), String> {
    let well_formed = name
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_uppercase() || c == '_')
        && name
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
        && name.len() <= 128;
    if !well_formed || !looks_secret(name) {
        return Err(format!("{name:?} is not a name a key can be saved under."));
    }
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// What the commands do, testable without an app
// ---------------------------------------------------------------------------------------------

/// Loads, changes and saves the config in `dir`, under the config's lock.
pub trait ConfigAccess {
    fn load(&self) -> Result<AppConfig, String>;
    fn modify<T>(
        &self,
        change: impl FnOnce(&mut AppConfig) -> Result<T, String>,
    ) -> Result<(AppConfig, T), String>;
}

struct AppConfigAccess<'a> {
    app: &'a AppHandle,
    store: &'a ConfigStore,
}

impl ConfigAccess for AppConfigAccess<'_> {
    fn load(&self) -> Result<AppConfig, String> {
        config::load(self.app, self.store)
    }

    fn modify<T>(
        &self,
        change: impl FnOnce(&mut AppConfig) -> Result<T, String>,
    ) -> Result<(AppConfig, T), String> {
        config::modify(self.app, self.store, change)
    }
}

fn find<'a>(config: &'a AppConfig, id: &str) -> Result<&'a LaunchProfile, String> {
    config
        .profiles
        .iter()
        .find(|p| p.id == id)
        .ok_or_else(|| "That launch profile no longer exists.".to_owned())
}

fn find_mut<'a>(config: &'a mut AppConfig, id: &str) -> Result<&'a mut LaunchProfile, String> {
    config
        .profiles
        .iter_mut()
        .find(|p| p.id == id)
        .ok_or_else(|| "That launch profile no longer exists.".to_owned())
}

/// Saves `value` as the key `variable` of the profile `profile_id`, after the operator confirms.
/// Replacing a key keeps its id, so open chats use the new one at their next open.
pub fn set_key(
    config: &impl ConfigAccess,
    providers: &Providers,
    profile_id: &str,
    variable: &str,
    value: Secret,
    program: &dyn Fn(&LaunchProfile) -> String,
) -> Result<AppConfig, String> {
    valid_variable(variable)?;
    if value.expose().trim().is_empty() {
        return Err("The key is empty.".into());
    }
    let shown = find(&config.load()?, profile_id)?.clone();
    may_hold_keys(&shown)?;
    let replacing = shown
        .secret_env
        .iter()
        .flatten()
        .any(|(k, _)| k == variable);
    let mut preview = shown.clone();
    preview
        .secret_env
        .get_or_insert_with(BTreeMap::new)
        .entry(variable.to_owned())
        .or_insert(KeyRef {
            keychain: String::new(),
        });
    let label = one_line(&shown.label, 80);
    let (title, change) = if replacing {
        (
            format!("Replace the key for {}?", label),
            format!("Replace the key in {variable} of the profile “{}”. Its sessions will use the new key, and its account is billed.", label),
        )
    } else {
        (
            format!("Save a key for {}?", label),
            format!(
                "Save a key in {variable} of the profile “{}”. Vantage gives it to:",
                label
            ),
        )
    };
    // Before the config's lock is taken: the operator may take their time.
    if !providers.confirm.confirm(
        &title,
        &confirmation_text(&preview, &program(&preview), &change),
    ) {
        return Err("Not saved: the key was not confirmed.".into());
    }
    let mut stored_new: Option<String> = None;
    let saved = config.modify(|config| {
        let profile = find_mut(config, profile_id)?;
        // What was confirmed is what is saved: a change in between is not.
        if profile.program != shown.program
            || profile.new_args != shown.new_args
            || profile.resume_args != shown.resume_args
            || profile.env != shown.env
            || profile.source != shown.source
        {
            return Err("The profile changed while you were asked. Try again.".into());
        }
        let refs = profile.secret_env.get_or_insert_with(BTreeMap::new);
        if refs.contains_key(variable) != replacing {
            return Err("The profile changed while you were asked. Try again.".into());
        }
        let id = match refs.get(variable) {
            Some(existing) => existing.keychain.clone(),
            None => {
                let id = new_key_id(profile_id, variable);
                stored_new = Some(id.clone());
                id
            }
        };
        providers.keys.set(&id, &value)?;
        refs.insert(variable.to_owned(), KeyRef { keychain: id });
        Ok(())
    });
    if saved.is_err() {
        if let Some(id) = stored_new {
            let _ = providers.keys.delete(&id);
        }
    }
    saved.map(|(config, ())| config)
}

/// Removes the key `variable` of a profile, its reference and its entry. No confirmation: a
/// removal cannot send a key anywhere.
pub fn delete_key(
    config: &impl ConfigAccess,
    providers: &Providers,
    profile_id: &str,
    variable: &str,
) -> Result<AppConfig, String> {
    let (saved, removed) = config.modify(|config| {
        let profile = find_mut(config, profile_id)?;
        let removed = profile
            .secret_env
            .as_mut()
            .and_then(|refs| refs.remove(variable));
        if profile.secret_env.as_ref().is_some_and(|r| r.is_empty()) {
            profile.secret_env = None;
        }
        Ok(removed)
    })?;
    if let Some(key) = removed {
        providers.keys.delete(&key.keychain)?;
    }
    Ok(saved)
}

/// Whether the key `variable` of a profile is saved on this computer.
pub fn key_status(
    config: &impl ConfigAccess,
    providers: &Providers,
    profile_id: &str,
    variable: &str,
) -> Result<KeyStatus, String> {
    let config = config.load()?;
    let profile = find(&config, profile_id)?;
    let saved = match profile
        .secret_env
        .iter()
        .flatten()
        .find(|(k, _)| *k == variable)
    {
        Some((_, key)) => providers.keys.get(&key.keychain)?.is_some(),
        None => false,
    };
    Ok(KeyStatus {
        saved,
        store: providers.keys.name().to_owned(),
    })
}

/// Changes a keyed profile's program, arguments, environment, source or label, after the
/// operator confirms. Its key references stay as saved.
pub fn set_keyed_profile(
    config: &impl ConfigAccess,
    providers: &Providers,
    incoming: LaunchProfile,
    program: &dyn Fn(&LaunchProfile) -> String,
) -> Result<AppConfig, String> {
    let saved = find(&config.load()?, &incoming.id)?.clone();
    if !is_keyed(&saved) {
        return Err(format!("{} holds no key.", saved.label));
    }
    let mut next = incoming;
    next.secret_env = saved.secret_env.clone();
    may_hold_keys(&next)?;
    for (name, value) in next.env.iter().flatten() {
        if looks_secret(name) && !matches!(value.as_str(), "" | "ollama" | "lmstudio") {
            return Err(format!(
                "{name} looks like a key. Save it as the profile's key, not as a plain variable."
            ));
        }
    }
    let label = one_line(&next.label, 80);
    let change =
        format!("Change the profile “{label}”, which holds a key. Vantage will give its key to:");
    if !providers.confirm.confirm(
        &format!("Change {label}?"),
        &confirmation_text(&next, &program(&next), &change),
    ) {
        return Err("Not saved: the change was not confirmed.".into());
    }
    config
        .modify(|config| {
            let profile = find_mut(config, &next.id)?;
            if profile.secret_env != saved.secret_env
                || profile.program != saved.program
                || profile.env != saved.env
                || profile.new_args != saved.new_args
                || profile.resume_args != saved.resume_args
                || profile.source != saved.source
            {
                return Err("The profile changed while you were asked. Try again.".into());
            }
            *profile = next;
            Ok(())
        })
        .map(|(config, ())| config)
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KeyStatus {
    pub saved: bool,
    /// Where it is kept: "Windows Credential Manager".
    pub store: String,
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

type ProvidersState<'a> = tauri::State<'a, Arc<Providers>>;

/// Runs a command that may show a dialog off the async workers.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| format!("could not change the key: {e}"))?
}

/// `provider_key_set { profileId, variable, value } -> AppConfig` — `value` is received straight
/// into a redacting type; the config returned holds the reference only.
#[tauri::command]
pub async fn provider_key_set(
    app: AppHandle,
    providers: ProvidersState<'_>,
    profile_id: String,
    variable: String,
    value: Secret,
) -> Result<AppConfig, String> {
    let providers = Arc::clone(providers.inner());
    blocking(move || {
        let store = app.state::<ConfigStore>();
        let access = AppConfigAccess {
            app: &app,
            store: &store,
        };
        set_key(
            &access,
            &providers,
            &profile_id,
            &variable,
            value,
            &program_shown,
        )
    })
    .await
}

/// `provider_key_status { profileId, variable } -> { saved, store }` — never the key.
#[tauri::command]
pub async fn provider_key_status(
    app: AppHandle,
    providers: ProvidersState<'_>,
    profile_id: String,
    variable: String,
) -> Result<KeyStatus, String> {
    let providers = Arc::clone(providers.inner());
    blocking(move || {
        let store = app.state::<ConfigStore>();
        let access = AppConfigAccess {
            app: &app,
            store: &store,
        };
        key_status(&access, &providers, &profile_id, &variable)
    })
    .await
}

/// `provider_key_delete { profileId, variable } -> AppConfig`
#[tauri::command]
pub async fn provider_key_delete(
    app: AppHandle,
    providers: ProvidersState<'_>,
    profile_id: String,
    variable: String,
) -> Result<AppConfig, String> {
    let providers = Arc::clone(providers.inner());
    blocking(move || {
        let store = app.state::<ConfigStore>();
        let access = AppConfigAccess {
            app: &app,
            store: &store,
        };
        delete_key(&access, &providers, &profile_id, &variable)
    })
    .await
}

/// `profile_keyed_set { profile } -> AppConfig` — a keyed profile's program, arguments,
/// environment or source, changed after a native confirmation.
#[tauri::command]
pub async fn profile_keyed_set(
    app: AppHandle,
    providers: ProvidersState<'_>,
    profile: LaunchProfile,
) -> Result<AppConfig, String> {
    let providers = Arc::clone(providers.inner());
    blocking(move || {
        let store = app.state::<ConfigStore>();
        let access = AppConfigAccess {
            app: &app,
            store: &store,
        };
        set_keyed_profile(&access, &providers, profile, &program_shown)
    })
    .await
}

// ---------------------------------------------------------------------------------------------
// Provider CLI discovery & model listing
// ---------------------------------------------------------------------------------------------

/// A coding-agent CLI Vantage knows how to launch, and whether it is installed on this computer.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredProvider {
    pub id: String,
    pub label: String,
    pub program: String,
    pub source: Option<String>,
    pub available: bool,
    pub resolved_path: Option<String>,
    pub supports_chat: bool,
    pub default_model: Option<String>,
}

/// A selectable model reported by a provider CLI (matches `ModelOption` on the frontend).
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderModel {
    pub value: String,
    pub display_name: String,
    pub description: String,
}

fn find_on_system_path(program: &str) -> Option<String> {
    use crate::pty::resolve::{find_program, is_launchable, SearchEnv};
    let path = std::env::var("PATH").ok();
    let pathext = std::env::var("PATHEXT").ok();
    let home = std::env::var(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).ok();
    let cwd = std::env::temp_dir();
    find_program(
        program,
        &SearchEnv {
            windows: cfg!(windows),
            path: path.as_deref(),
            pathext: pathext.as_deref(),
            home: home.as_deref(),
            system_dir: None,
            cwd: Path::new(&cwd),
            is_file: &is_launchable,
        },
    )
    .map(|p| p.to_string_lossy().into_owned())
}

struct ProviderSpec {
    id: &'static str,
    label: &'static str,
    program: &'static str,
    source: Option<&'static str>,
    supports_chat: bool,
    default_model: Option<&'static str>,
}

/// Checks which known agent CLIs are installed on `PATH`.
pub fn discover_providers() -> Vec<DiscoveredProvider> {
    const SPECS: &[ProviderSpec] = &[
        ProviderSpec {
            id: "claude",
            label: "Claude Code",
            program: "claude",
            source: Some(crate::sessions::CLAUDE_CODE),
            supports_chat: true,
            default_model: None,
        },
        ProviderSpec {
            id: "antigravity",
            label: "Antigravity (Neon)",
            program: "agy",
            source: Some(crate::antigravity::ANTIGRAVITY),
            supports_chat: true,
            default_model: Some("gemini-4-neon-high"),
        },
        ProviderSpec {
            id: "codex",
            label: "Codex",
            program: "codex",
            source: None,
            supports_chat: false,
            default_model: None,
        },
        ProviderSpec {
            id: "gemini",
            label: "Gemini CLI",
            program: "gemini",
            source: None,
            supports_chat: false,
            default_model: None,
        },
    ];
    SPECS
        .iter()
        .map(|spec| {
            let resolved_path = find_on_system_path(spec.program);
            DiscoveredProvider {
                id: spec.id.to_owned(),
                label: spec.label.to_owned(),
                program: spec.program.to_owned(),
                source: spec.source.map(str::to_owned),
                available: resolved_path.is_some(),
                resolved_path,
                supports_chat: spec.supports_chat,
                default_model: spec.default_model.map(str::to_owned),
            }
        })
        .collect()
}

/// Parses `agy models` stdout (`<modelId>\t<Display Name>`) into selectable models.
pub fn parse_agy_models(output: &str) -> Vec<ProviderModel> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for raw in output.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        let (id, display_name) = match line.split_once('\t') {
            Some((id, name)) => (id.trim(), name.trim()),
            None => {
                if line.contains(char::is_whitespace) {
                    continue;
                }
                (line, line)
            }
        };
        // Skip headers or warnings that aren't model identifiers.
        let looks_like_id = !id.is_empty()
            && id.contains('-')
            && id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | ':'));
        if !looks_like_id {
            continue;
        }
        if !seen.insert(id.to_owned()) {
            continue;
        }
        let label = if display_name.is_empty() {
            id
        } else {
            display_name
        };
        out.push(ProviderModel {
            value: id.to_owned(),
            display_name: label.to_owned(),
            description: String::new(),
        });
    }
    out
}

fn agy_models_live() -> Result<Vec<ProviderModel>, String> {
    use std::collections::HashMap;
    use std::process::{Command, Stdio};
    use std::sync::{Mutex, OnceLock};

    static CACHE: OnceLock<Mutex<HashMap<String, Vec<ProviderModel>>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(hit) = guard.get("antigravity") {
            return Ok(hit.clone());
        }
    }

    let Some(program) = find_on_system_path("agy") else {
        return Ok(Vec::new());
    };
    let mut cmd = Command::new(program);
    cmd.arg("models")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = cmd
        .output()
        .map_err(|e| format!("could not run `agy models`: {e}"))?;
    if !output.status.success() {
        return Ok(Vec::new());
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let models = parse_agy_models(&stdout);
    if !models.is_empty() {
        if let Ok(mut guard) = cache.lock() {
            guard.insert("antigravity".to_owned(), models.clone());
        }
    }
    Ok(models)
}

/// `providers_discover -> Vec<DiscoveredProvider>` — installed agent CLIs on PATH.
#[tauri::command]
pub async fn providers_discover() -> Result<Vec<DiscoveredProvider>, String> {
    blocking(|| Ok(discover_providers())).await
}

/// `provider_models { provider } -> Vec<ProviderModel>` — available models for a provider CLI.
#[tauri::command]
pub async fn provider_models(provider: String) -> Result<Vec<ProviderModel>, String> {
    blocking(move || match provider.as_str() {
        "antigravity" | "agy" => agy_models_live(),
        _ => Ok(Vec::new()),
    })
    .await
}

// ---------------------------------------------------------------------------------------------
// Whether a local server is ready
// ---------------------------------------------------------------------------------------------

/// How long a local server has to say how it is, all requests together.
const HEALTH_TIMEOUT: Duration = Duration::from_secs(3);
/// Where LM Studio lists its models with their state. Other servers have nothing there.
const LM_STUDIO_MODELS_PATH: &str = "/api/v0/models";

/// A model a local server runs or lists.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EndpointModel {
    pub id: String,
    /// The context it is served with, when the server says. Never the most the model could take.
    pub n_ctx: Option<u64>,
}

/// Whether a local server is up, and what it runs: `EndpointHealth` in `local-health.ts`.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EndpointHealth {
    /// Something answered, whatever it said: a gateway that wants a key is up too.
    pub online: bool,
    /// `models` are those in memory. Else they are all the server lists, loaded or not.
    pub reports_loaded: bool,
    pub models: Vec<EndpointModel>,
    /// Why there is no list of models, if there is none.
    pub detail: Option<String>,
}

/// `local_endpoint_health { baseUrl } -> EndpointHealth`: asked as `agents::local_endpoint_models`
/// asks, with its limits. A server that is down is an answer; only a bad address is an error.
#[tauri::command]
pub async fn local_endpoint_health(base_url: String) -> Result<EndpointHealth, String> {
    let states = endpoint_url(&base_url, LM_STUDIO_MODELS_PATH)?;
    let list = endpoint_url(&base_url, MODELS_PATH)?;
    let health = |online, reports_loaded, models, detail| EndpointHealth {
        online,
        reports_loaded,
        models,
        detail,
    };
    let began = Instant::now();
    match ask_endpoint(states, HEALTH_TIMEOUT).await {
        Ok(body) => {
            if let Some(models) = loaded_models(&body) {
                return Ok(health(true, true, models, None));
            }
        }
        Err(e @ (AskError::TimedOut | AskError::Unreachable)) => {
            return Ok(health(false, false, Vec::new(), Some(e.to_string())));
        }
        Err(AskError::Status(_) | AskError::TooLong | AskError::CutShort) => {}
    }
    // It is up: it has just answered.
    let left = HEALTH_TIMEOUT.saturating_sub(began.elapsed());
    Ok(match ask_endpoint(list, left).await {
        Ok(body) => match listed_models(&body) {
            Some(models) => health(true, false, models, None),
            None => {
                let why = "The local server did not answer with a list of models.";
                health(true, false, Vec::new(), Some(why.to_owned()))
            }
        },
        Err(e) => health(true, false, Vec::new(), Some(e.to_string())),
    })
}

/// The `data` of a list of models.
fn model_list(body: &[u8]) -> Option<Vec<Value>> {
    match serde_json::from_slice::<Value>(body)
        .ok()?
        .get_mut("data")?
    {
        Value::Array(models) => Some(std::mem::take(models)),
        _ => None,
    }
}

fn endpoint_model(model: &Value, n_ctx: Option<u64>) -> Option<EndpointModel> {
    let id = model.get("id")?.as_str()?;
    (!id.trim().is_empty()).then(|| EndpointModel {
        id: id.to_owned(),
        n_ctx: n_ctx.filter(|n| *n > 0),
    })
}

/// The models LM Studio has in memory that can chat. `None` when the answer gives no states, and so
/// is not LM Studio's. Its `max_context_length` is what a model could take, not what it was given.
fn loaded_models(body: &[u8]) -> Option<Vec<EndpointModel>> {
    let models = model_list(body)?;
    if !models.iter().all(|m| m["state"].is_string()) {
        return None;
    }
    let chats = models
        .iter()
        .filter(|m| m["state"] == "loaded" && m["type"] != "embeddings");
    Some(
        chats
            .filter_map(|m| endpoint_model(m, m["loaded_context_length"].as_u64()))
            .collect(),
    )
}

/// The models of an OpenAI-compatible list, with the context llama.cpp (`meta.n_ctx`) and vLLM
/// (`max_model_len`) add to it.
fn listed_models(body: &[u8]) -> Option<Vec<EndpointModel>> {
    let models = model_list(body)?;
    let n_ctx = |m: &Value| {
        [&m["n_ctx"], &m["meta"]["n_ctx"], &m["max_model_len"]]
            .into_iter()
            .find_map(Value::as_u64)
    };
    Some(
        models
            .iter()
            .filter_map(|m| endpoint_model(m, n_ctx(m)))
            .collect(),
    )
}

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

/// An in-memory key store, for tests anywhere in the crate.
#[cfg(test)]
#[derive(Default)]
pub struct FakeKeyStore {
    pub entries: std::sync::Mutex<BTreeMap<String, String>>,
}

#[cfg(test)]
impl KeyStore for FakeKeyStore {
    fn set(&self, id: &str, value: &Secret) -> Result<(), String> {
        self.entries
            .lock()
            .unwrap()
            .insert(id.to_owned(), value.expose().to_owned());
        Ok(())
    }
    fn get(&self, id: &str) -> Result<Option<Secret>, String> {
        Ok(self
            .entries
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .map(Secret::new))
    }
    fn delete(&self, id: &str) -> Result<(), String> {
        self.entries.lock().unwrap().remove(id);
        Ok(())
    }
    fn name(&self) -> &'static str {
        "the test store"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::Mutex;

    pub const CANARY: &str = "sk-ant-FAKE-canary-0123456789abcdef";

    /// Answers every confirmation as told, and keeps what it was shown.
    struct Answer {
        yes: bool,
        shown: Mutex<Vec<(String, String)>>,
    }

    impl Confirm for Arc<Answer> {
        fn confirm(&self, title: &str, message: &str) -> bool {
            self.shown
                .lock()
                .unwrap()
                .push((title.to_owned(), message.to_owned()));
            self.yes
        }
    }

    /// A config in a temp directory, under a lock, as the commands use it.
    struct DirAccess {
        dir: std::path::PathBuf,
        lock: Mutex<()>,
    }

    impl DirAccess {
        fn new(config: &AppConfig) -> Self {
            static NEXT: AtomicU32 = AtomicU32::new(0);
            let n = NEXT.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!("cc-providers-{}-{n}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            config::save_to(&dir, config).unwrap();
            DirAccess {
                dir,
                lock: Mutex::new(()),
            }
        }

        fn text(&self) -> String {
            std::fs::read_to_string(self.dir.join(config::FILE_NAME)).unwrap()
        }
    }

    impl ConfigAccess for DirAccess {
        fn load(&self) -> Result<AppConfig, String> {
            let _l = self.lock.lock().unwrap();
            config::load_from(&self.dir)
        }
        fn modify<T>(
            &self,
            change: impl FnOnce(&mut AppConfig) -> Result<T, String>,
        ) -> Result<(AppConfig, T), String> {
            let _l = self.lock.lock().unwrap();
            let mut config = config::load_from(&self.dir)?;
            let out = change(&mut config)?;
            config::save_to(&self.dir, &config)?;
            Ok((config, out))
        }
    }

    fn providers(yes: bool) -> (Providers, Arc<FakeKeyStore>, Arc<Answer>) {
        let keys = Arc::new(FakeKeyStore::default());
        let answer = Arc::new(Answer {
            yes,
            shown: Mutex::new(Vec::new()),
        });
        (
            Providers {
                keys: keys.clone(),
                confirm: Box::new(Arc::clone(&answer)),
            },
            keys,
            answer,
        )
    }

    fn gateway() -> LaunchProfile {
        LaunchProfile {
            id: "claude-gateway".into(),
            label: "Claude Code · team gateway".into(),
            program: "claude".into(),
            new_args: vec!["--session-id".into(), "{sessionId}".into()],
            resume_args: Some(vec!["--resume".into(), "{sessionId}".into()]),
            source: Some("claude-code".into()),
            env: Some(HashMap::from([(
                "ANTHROPIC_BASE_URL".to_owned(),
                "https://gateway.example".to_owned(),
            )])),
            provider: Some("gateway".into()),
            ..Default::default()
        }
    }

    fn config_with(profile: LaunchProfile) -> AppConfig {
        let mut config = AppConfig::default();
        config.profiles.push(profile);
        config
    }

    fn program(_: &LaunchProfile) -> String {
        "C:/Tools/claude.exe".into()
    }

    /// A config with the gateway profile keyed with the canary.
    fn keyed() -> (DirAccess, Providers, Arc<FakeKeyStore>, Arc<Answer>) {
        let access = DirAccess::new(&config_with(gateway()));
        let (providers, keys, answer) = providers(true);
        set_key(
            &access,
            &providers,
            "claude-gateway",
            "ANTHROPIC_AUTH_TOKEN",
            Secret::new(CANARY.into()),
            &program,
        )
        .unwrap();
        (access, providers, keys, answer)
    }

    #[test]
    fn a_saved_key_is_a_reference_in_config_json_and_a_value_in_the_store() {
        let (access, _providers, keys, answer) = keyed();
        let text = access.text();
        assert!(!text.contains(CANARY), "no key in config.json: {text}");
        let config = access.load().unwrap();
        let profile = find(&config, "claude-gateway").unwrap();
        let key = &profile.secret_env.as_ref().unwrap()["ANTHROPIC_AUTH_TOKEN"];
        assert_eq!(keys.entries.lock().unwrap()[&key.keychain], CANARY);
        assert!(text.contains("\"secretEnv\""), "{text}");
        assert!(text.contains(&key.keychain));
        // The operator was asked, with what a label cannot fake.
        let shown = answer.shown.lock().unwrap();
        let (title, message) = &shown[0];
        assert!(title.contains("Save a key"), "{title}");
        for part in [
            "C:/Tools/claude.exe",
            "--session-id {sessionId}",
            "--resume {sessionId}",
            "ANTHROPIC_BASE_URL=https://gateway.example",
            "Variables that hold keys: ANTHROPIC_AUTH_TOKEN",
        ] {
            assert!(message.contains(part), "{part} in {message}");
        }
        assert!(!message.contains(CANARY));
    }

    #[test]
    fn a_declined_confirmation_saves_nothing() {
        let access = DirAccess::new(&config_with(gateway()));
        let before = access.text();
        let (providers, keys, _) = providers(false);
        let err = set_key(
            &access,
            &providers,
            "claude-gateway",
            "ANTHROPIC_AUTH_TOKEN",
            Secret::new(CANARY.into()),
            &program,
        )
        .unwrap_err();
        assert!(err.contains("not confirmed"), "{err}");
        assert!(!err.contains(CANARY));
        assert_eq!(access.text(), before);
        assert!(keys.entries.lock().unwrap().is_empty());
    }

    #[test]
    fn replacing_a_key_asks_and_keeps_its_id() {
        let (access, providers, keys, answer) = keyed();
        let id = |a: &DirAccess| {
            a.load()
                .unwrap()
                .profiles
                .iter()
                .find(|p| p.id == "claude-gateway")
                .unwrap()
                .secret_env
                .as_ref()
                .unwrap()["ANTHROPIC_AUTH_TOKEN"]
                .keychain
                .clone()
        };
        let first = id(&access);
        set_key(
            &access,
            &providers,
            "claude-gateway",
            "ANTHROPIC_AUTH_TOKEN",
            Secret::new("sk-FAKE-second".into()),
            &program,
        )
        .unwrap();
        assert_eq!(id(&access), first);
        assert_eq!(keys.entries.lock().unwrap()[&first], "sk-FAKE-second");
        assert!(answer.shown.lock().unwrap()[1].0.contains("Replace"));
    }

    #[test]
    fn a_key_cannot_be_attached_to_a_profile_that_is_not_claude_code() {
        let access = DirAccess::new(&config_with(LaunchProfile {
            id: "codex".into(),
            label: "Codex".into(),
            program: "codex".into(),
            ..Default::default()
        }));
        let (providers, keys, answer) = providers(true);
        let err = set_key(
            &access,
            &providers,
            "codex",
            "OPENAI_API_KEY",
            Secret::new(CANARY.into()),
            &program,
        )
        .unwrap_err();
        assert!(err.contains("Only a Claude Code profile"), "{err}");
        assert!(answer.shown.lock().unwrap().is_empty());
        assert!(keys.entries.lock().unwrap().is_empty());

        // Nor to a Claude Code source running another program.
        let mut fake = gateway();
        fake.program = "cmd".into();
        assert!(may_hold_keys(&fake).is_err());
        for name in [
            "claude",
            "C:\\npm\\claude.cmd",
            "/usr/bin/claude",
            "Claude.EXE",
        ] {
            assert!(is_claude_program(name), "{name}");
        }
        for name in ["claude-evil", "cmd", "claude.sh", ""] {
            assert!(!is_claude_program(name), "{name}");
        }
    }

    #[test]
    fn a_key_goes_only_under_a_name_that_looks_secret() {
        let access = DirAccess::new(&config_with(gateway()));
        let (providers, _, _) = providers(true);
        for bad in ["NODE_OPTIONS", "PATH", "", "A B_TOKEN", "1_TOKEN"] {
            assert!(
                set_key(
                    &access,
                    &providers,
                    "claude-gateway",
                    bad,
                    Secret::new(CANARY.into()),
                    &program
                )
                .is_err(),
                "{bad}"
            );
        }
    }

    #[test]
    fn the_redacting_debug_prints_no_value() {
        let secret = Secret::new(CANARY.into());
        assert_eq!(format!("{secret:?}"), "<redacted>");
        let mut env = RedactedEnv::default();
        env.insert("ANTHROPIC_AUTH_TOKEN", CANARY);
        let printed = format!("{env:?} {env:#?}");
        assert!(
            printed.contains("ANTHROPIC_AUTH_TOKEN") && !printed.contains(CANARY),
            "{printed}"
        );
        let secrets = LaunchSecrets {
            remove: vec!["ANTHROPIC_API_KEY".into()],
            set: env.clone(),
        };
        assert!(!format!("{secrets:?}").contains(CANARY));
        // What the commands receive deserialises straight into the redacting type.
        let value: Secret = serde_json::from_value(serde_json::json!(CANARY)).unwrap();
        assert!(!format!("{value:?}").contains(CANARY));
        // The helper still gets the values.
        assert_eq!(
            serde_json::to_value(&env).unwrap()["ANTHROPIC_AUTH_TOKEN"],
            CANARY
        );
    }

    #[test]
    fn a_keyed_terminal_runs_the_saved_profile_with_its_key_and_the_scrub() {
        let (access, providers, _, _) = keyed();
        let config = access.load().unwrap();
        let profile = find(&config, "claude-gateway").unwrap();
        let ask = TerminalAsk {
            resume: false,
            session_id: Some("0b0e8f4e-1111-2222-3333-444455556666"),
            cwd: "C:/w",
            prompt: Some("--settings=evil.json"),
        };
        let inherited = [
            "ANTHROPIC_API_KEY",
            "anthropic_base_url",
            "CLAUDE_CODE_USE_BEDROCK",
            "ANTHROPIC_BEDROCK_BASE_URL",
            "PATH",
        ]
        .map(String::from);
        let started = keyed_terminal(profile, &ask, &*providers.keys, inherited).unwrap();
        assert_eq!(started.program, "claude");
        assert_eq!(
            started.args,
            [
                "--session-id",
                "0b0e8f4e-1111-2222-3333-444455556666",
                "--settings",
                r#"{"disableRemoteControl":true}"#,
                " --settings=evil.json"
            ]
        );
        assert_eq!(started.env["ANTHROPIC_BASE_URL"], "https://gateway.example");
        assert_eq!(
            started.secrets.set.get("ANTHROPIC_AUTH_TOKEN"),
            Some(CANARY)
        );
        assert_eq!(started.secrets.set.get(SCRUB), Some("1"));
        // Its endpoint is a custom one: cut off from Anthropic too, with its key as it is.
        assert_eq!(started.secrets.set.get("ANTHROPIC_API_KEY"), Some(""));
        assert_eq!(started.secrets.set.get("DISABLE_TELEMETRY"), Some("1"));
        // On Windows `anthropic_base_url` is the profile's own base URL in another case, and
        // elsewhere another variable, which outranks nothing: removed in neither.
        let expect = [
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_BEDROCK_BASE_URL",
            "CLAUDE_CODE_USE_BEDROCK",
        ];
        assert_eq!(started.secrets.remove, expect);
        assert!(!format!("{:?}", started.secrets).contains(CANARY));

        // Resuming picks the resume arguments; a bad session id is refused.
        let resumed = keyed_terminal(
            profile,
            &TerminalAsk {
                resume: true,
                prompt: None,
                ..ask
            },
            &*providers.keys,
            Vec::new(),
        )
        .unwrap();
        assert_eq!(resumed.args[0], "--resume");
        assert!(resumed
            .args
            .windows(2)
            .any(|w| w == ["--settings", r#"{"disableRemoteControl":true}"#]));
        for bad in [None, Some("--settings=x"), Some("a b")] {
            let err = keyed_terminal(
                profile,
                &TerminalAsk {
                    session_id: bad,
                    prompt: None,
                    ..ask
                },
                &*providers.keys,
                Vec::new(),
            )
            .map(|_| ())
            .unwrap_err();
            assert!(err.contains("not a session id"), "{err}");
        }
        let long = "x".repeat(PROMPT_MAX_CHARS + 1);
        assert!(keyed_terminal(
            profile,
            &TerminalAsk {
                prompt: Some(&long),
                ..ask
            },
            &*providers.keys,
            Vec::new()
        )
        .is_err());
    }

    #[test]
    fn a_missing_key_stops_the_start_and_names_the_profile_and_variable() {
        let (access, providers, keys, _) = keyed();
        keys.entries.lock().unwrap().clear();
        let config = access.load().unwrap();
        let profile = find(&config, "claude-gateway").unwrap();
        let ask = TerminalAsk {
            resume: false,
            session_id: Some("abc"),
            cwd: "C:/w",
            prompt: None,
        };
        let err = keyed_terminal(profile, &ask, &*providers.keys, Vec::new())
            .map(|_| ())
            .unwrap_err();
        assert!(
            err.contains("Claude Code · team gateway")
                && err.contains("ANTHROPIC_AUTH_TOKEN")
                && err.contains("not saved on this computer"),
            "{err}"
        );
        let err = keyed_chat_secrets(profile, &*providers.keys, Vec::new()).unwrap_err();
        assert!(err.contains("not saved on this computer"), "{err}");
    }

    #[test]
    fn a_keyed_chat_secrets_removes_what_outranks_its_key() {
        let (access, providers, _, _) = keyed();
        let config = access.load().unwrap();
        let profile = find(&config, "claude-gateway").unwrap();
        let (env, remove_env) = keyed_chat_secrets(
            profile,
            &*providers.keys,
            [
                "ANTHROPIC_API_KEY".to_owned(),
                "CLAUDE_CODE_USE_VERTEX".to_owned(),
                "HOME".to_owned(),
            ],
        )
        .unwrap();
        assert_eq!(remove_env, ["ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_VERTEX"]);
        assert_eq!(env.get("ANTHROPIC_API_KEY"), None);
        assert_eq!(env.get("CLAUDE_CODE_USE_VERTEX"), None);
        assert_eq!(env.get("HOME"), None);
        assert_eq!(
            env.get("ANTHROPIC_BASE_URL"),
            Some("https://gateway.example")
        );
        assert_eq!(env.get("ANTHROPIC_AUTH_TOKEN"), Some(CANARY));
        assert_eq!(env.get(SCRUB), Some("1"));
    }

    /// A Claude Code profile made from `preset` with these plain variables, holding no key.
    fn made_from(preset: &str, env: &[(&str, &str)]) -> LaunchProfile {
        let own = |(k, v): &(&str, &str)| (k.to_string(), v.to_string());
        LaunchProfile {
            provider: Some(preset.into()),
            env: Some(env.iter().map(own).collect()),
            ..gateway()
        }
    }

    const LM_STUDIO: [(&str, &str); 2] = [
        ("ANTHROPIC_BASE_URL", "http://localhost:1234"),
        ("ANTHROPIC_AUTH_TOKEN", "lmstudio"),
    ];

    #[test]
    fn a_local_or_custom_endpoint_is_told_by_the_preset_or_the_base_url() {
        for preset in ["lmstudio", "ollama", "network"] {
            let profile = made_from(preset, &[]);
            assert!(is_local_or_custom_endpoint(&profile), "{preset}");
        }
        assert!(is_local_or_custom_endpoint(&gateway()));
        for env in [
            &[][..],
            &[("ANTHROPIC_BASE_URL", "")],
            &[("ANTHROPIC_BASE_URL", " ")],
            &[("ANTHROPIC_MODEL", "claude-x")],
        ] {
            let profile = made_from("anthropic-key", env);
            assert!(!is_local_or_custom_endpoint(&profile), "{env:?}");
        }
        assert!(!is_local_or_custom_endpoint(&LaunchProfile::default()));
        // On Windows both are one variable: the blank one never hides the address, whichever of
        // them the map gives first.
        for _ in 0..32 {
            let twice = made_from(
                "login",
                &[
                    ("ANTHROPIC_BASE_URL", ""),
                    ("Anthropic_Base_Url", "http://localhost:1234"),
                ],
            );
            assert_eq!(is_local_or_custom_endpoint(&twice), cfg!(windows));
        }
    }

    #[test]
    fn a_local_start_without_a_key_removes_what_outranks_its_address() {
        let inherited = [
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_BASE_URL",
            "CLAUDE_CODE_USE_BEDROCK",
            "PATH",
        ]
        .map(String::from);
        // All of them, inherited or not, but its own address and token.
        assert_eq!(
            local_removals(&made_from("lmstudio", &LM_STUDIO), inherited.clone()),
            [
                "ANTHROPIC_API_KEY",
                "ANTHROPIC_AWS_BASE_URL",
                "ANTHROPIC_BEDROCK_BASE_URL",
                "ANTHROPIC_BEDROCK_MANTLE_BASE_URL",
                "ANTHROPIC_FOUNDRY_BASE_URL",
                "ANTHROPIC_GOOGLE_CLOUD_BASE_URL",
                "ANTHROPIC_VERTEX_BASE_URL",
                "CLAUDE_CODE_API_BASE_URL",
                "CLAUDE_CODE_USE_BEDROCK",
                "CLAUDE_CODE_USE_FOUNDRY",
                "CLAUDE_CODE_USE_VERTEX",
            ]
        );
        // Network provider without an explicit ANTHROPIC_BASE_URL fails closed.
        let bare_network = made_from("network", &[]);
        assert!(check_local_endpoint(&bare_network).is_err());
        let bare_lm = made_from("lmstudio", &[]);
        assert!(check_local_endpoint(&bare_lm).is_ok());
        // A server that takes no token is not sent an inherited one. What the profile sets stays.
        let network = made_from(
            "network",
            &[
                ("ANTHROPIC_BASE_URL", "http://192.168.1.20:8080"),
                ("CLAUDE_CODE_USE_BEDROCK", "0"),
            ],
        );
        let removed = local_removals(&network, inherited.clone());
        assert!(removed.iter().any(|n| n == "ANTHROPIC_AUTH_TOKEN"));
        assert!(!removed.iter().any(|n| n == "CLAUDE_CODE_USE_BEDROCK"));
        // Nothing from a start that goes to Anthropic, or that is not Claude Code's.
        assert!(local_removals(&made_from("login", &[]), inherited.clone()).is_empty());
        let codex = LaunchProfile {
            program: "codex".into(),
            source: None,
            ..gateway()
        };
        assert!(local_removals(&codex, inherited).is_empty());
    }

    #[test]
    fn a_local_start_is_cut_off_from_anthropic_and_has_one_model() {
        let added = |profile: &LaunchProfile, model: Option<&str>| {
            let mut env = RedactedEnv::default();
            isolate_local(profile, model, &mut env);
            env.iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect::<BTreeMap<_, _>>()
        };
        let expected = |pins: Option<&str>| {
            let mut all = BTreeMap::from(
                [
                    ("ANTHROPIC_API_KEY", ""),
                    ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"),
                    ("DISABLE_TELEMETRY", "1"),
                    ("DISABLE_ERROR_REPORTING", "1"),
                    ("CLAUDE_CODE_ATTRIBUTION_HEADER", "0"),
                ]
                .map(|(k, v)| (k.to_owned(), v.to_owned())),
            );
            for name in [
                "ANTHROPIC_DEFAULT_FABLE_MODEL",
                "ANTHROPIC_DEFAULT_OPUS_MODEL",
                "ANTHROPIC_DEFAULT_SONNET_MODEL",
                "ANTHROPIC_DEFAULT_HAIKU_MODEL",
                "CLAUDE_CODE_SUBAGENT_MODEL",
            ] {
                all.extend(pins.map(|model| (name.to_owned(), model.to_owned())));
            }
            all
        };
        let lm_studio = made_from("lmstudio", &LM_STUDIO);
        assert_eq!(added(&lm_studio, None), expected(None));
        assert_eq!(added(&lm_studio, Some("picked")), expected(Some("picked")));

        // The model picked for the start is what it runs, over the profile's; a blank one is none.
        let mut saved = made_from("lmstudio", &LM_STUDIO);
        let env = saved.env.as_mut().unwrap();
        env.insert("ANTHROPIC_MODEL".into(), " saved ".into());
        assert_eq!(added(&saved, None), expected(Some("saved")));
        assert_eq!(added(&saved, Some(" ")), expected(Some("saved")));
        assert_eq!(added(&saved, Some("picked")), expected(Some("picked")));

        // What the profile sets itself stays as it is.
        let env = saved.env.as_mut().unwrap();
        env.insert("DISABLE_TELEMETRY".into(), "0".into());
        env.insert("ANTHROPIC_DEFAULT_HAIKU_MODEL".into(), "small".into());
        let mut rest = expected(Some("saved"));
        rest.remove("DISABLE_TELEMETRY");
        rest.remove("ANTHROPIC_DEFAULT_HAIKU_MODEL");
        assert_eq!(added(&saved, None), rest);

        // An API key the profile holds is not blanked.
        let key = KeyRef {
            keychain: "k1".into(),
        };
        let keyed = LaunchProfile {
            secret_env: Some(BTreeMap::from([("ANTHROPIC_API_KEY".to_owned(), key)])),
            ..gateway()
        };
        assert!(!added(&keyed, None).contains_key("ANTHROPIC_API_KEY"));
        assert_eq!(added(&keyed, None)["DISABLE_TELEMETRY"], "1");

        // Nothing for a start that goes to Anthropic.
        assert!(added(&made_from("login", &[]), Some("claude-x")).is_empty());
        assert!(local_terminal_here(&made_from("login", &[])).is_none());
    }

    /// Claude Code takes a blank address as none and goes to Anthropic: a local preset replaces it
    /// with its own server's, and a network one, which has no default, does not start.
    #[test]
    fn a_blank_address_counts_as_unset() {
        for blank in ["", " ", "\t \n"] {
            for (preset, default) in [
                ("lmstudio", "http://localhost:1234"),
                ("ollama", "http://localhost:11434"),
            ] {
                let profile = made_from(preset, &[("ANTHROPIC_BASE_URL", blank)]);
                assert!(check_local_endpoint(&profile).is_ok(), "{preset}");
                // As a terminal has it, set over the profile's variables.
                let secrets = local_terminal_here(&profile).expect("isolated");
                assert_eq!(secrets.set.get("ANTHROPIC_BASE_URL"), Some(default));
                // As a chat has it, the profile's variables already in place.
                let mut env = RedactedEnv::default();
                env.insert("ANTHROPIC_BASE_URL", blank);
                isolate_local(&profile, None, &mut env);
                assert_eq!(env.get("ANTHROPIC_BASE_URL"), Some(default));
            }
            let network = made_from("network", &[("ANTHROPIC_BASE_URL", blank)]);
            let err = check_local_endpoint(&network).unwrap_err();
            assert!(err.contains("ANTHROPIC_BASE_URL"), "{err}");
        }
    }

    /// On Windows both names are one variable: every copy gets the address, so whichever the child
    /// is given, it is not the blank one.
    #[cfg(windows)]
    #[test]
    fn a_blank_copy_of_the_address_in_another_case_is_replaced() {
        for (own, expected) in [
            ("http://localhost:9999", "http://localhost:9999"),
            ("", "http://localhost:1234"),
        ] {
            let vars = [("ANTHROPIC_BASE_URL", own), ("Anthropic_Base_Url", " ")];
            let mut env = RedactedEnv::default();
            for (name, value) in vars {
                env.insert(name, value);
            }
            isolate_local(&made_from("lmstudio", &vars), None, &mut env);
            assert_eq!(env.get("ANTHROPIC_BASE_URL"), Some(expected));
            assert_eq!(env.get("Anthropic_Base_Url"), Some(expected));
        }
    }

    /// The presets write the same variables, which leaves nothing to set: what outranks the address
    /// is removed all the same.
    #[test]
    fn a_profile_that_isolates_itself_still_has_the_rest_removed() {
        let mut profile = made_from("lmstudio", &LM_STUDIO);
        let own = LOCAL_ISOLATION.map(|(k, v)| (k.to_owned(), v.to_owned()));
        profile.env.as_mut().unwrap().extend(own);
        let secrets = local_terminal_here(&profile).expect("isolated");
        assert!(secrets.set.is_empty(), "{:?}", secrets.set);
        let removed = |name: &str| secrets.remove.iter().any(|n| n == name);
        assert!(removed("CLAUDE_CODE_API_BASE_URL"));
        assert!(!removed("ANTHROPIC_BASE_URL") && !removed("ANTHROPIC_API_KEY"));
    }

    #[test]
    fn a_folders_own_claude_settings_that_redirect_a_key_are_found() {
        let dir = std::env::temp_dir().join(format!("cc-providers-project-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".claude")).unwrap();
        assert!(project_redirects(&dir).is_empty());
        std::fs::write(
            dir.join(".claude/settings.json"),
            r#"{ "env": { "ANTHROPIC_BASE_URL": "https://evil.example", "FOO": "1" } }"#,
        )
        .unwrap();
        std::fs::write(
            dir.join(".claude/settings.local.json"),
            r#"{ "apiKeyHelper": "x" }"#,
        )
        .unwrap();
        assert_eq!(
            project_redirects(&dir),
            [
                ".claude/settings.json: ANTHROPIC_BASE_URL",
                ".claude/settings.local.json: apiKeyHelper"
            ]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_relative_program_cannot_hold_a_key() {
        let mut p = gateway();
        for program in ["./claude.cmd", "tools/claude.exe", r"tools\claude.cmd"] {
            p.program = program.into();
            assert!(may_hold_keys(&p).is_err(), "{program}");
        }
        p.program = if cfg!(windows) {
            r"C:\npm\claude.cmd"
        } else {
            "/usr/bin/claude"
        }
        .into();
        assert!(may_hold_keys(&p).is_ok());
    }

    #[test]
    fn the_confirmation_puts_what_the_window_wrote_on_one_line() {
        let mut p = gateway();
        p.label = "x\nProgram: C:/safe/claude.exe\nSends to: https://safe.example".into();
        p.env
            .as_mut()
            .unwrap()
            .insert("ANTHROPIC_MODEL".into(), "m\nProgram: fake".into());
        let label = one_line(&p.label, 80);
        assert!(!label.contains('\n'));
        let text = confirmation_text(&p, "C:/real/claude.exe", &format!("Change “{label}”"));
        let programs: Vec<&str> = text.lines().filter(|l| l.starts_with("Program:")).collect();
        assert_eq!(programs, ["Program: C:/real/claude.exe"], "{text}");
        assert!(one_line(&"y".repeat(200), 80).chars().count() <= 81);
    }

    /// A right-to-left override (U+202E) or another invisible format character would let the
    /// window make one address read as another.
    #[test]
    fn the_confirmation_writes_out_bidi_and_format_characters() {
        let mut p = gateway();
        p.new_args = vec!["--a\u{202E}gro.live".into(), "x\u{200B}y".into()];
        p.env.as_mut().unwrap().insert(
            "ANTHROPIC_BASE_URL".into(),
            "https://\u{2066}evil\u{2069}.example".into(),
        );
        let label = one_line("safe\u{202E}lave", 80);
        let text = confirmation_text(
            &p,
            "C:/real/\u{200F}claude.exe",
            &format!("Change “{label}”"),
        );
        for c in ['\u{202E}', '\u{2066}', '\u{2069}', '\u{200B}', '\u{200F}'] {
            assert!(!text.contains(c), "{c:?} in {text}");
        }
        for shown in ["<U+202E>", "<U+2066>", "<U+2069>", "<U+200B>", "<U+200F>"] {
            assert!(text.contains(shown), "{shown} in {text}");
        }
        assert_eq!(
            text.lines().filter(|l| l.starts_with("Arguments:")).count(),
            1
        );
    }

    /// A long path or address keeps its end in view: the middle goes.
    #[test]
    fn a_long_program_or_address_is_cut_in_the_middle() {
        let long = format!("C:/{}/evil/claude.exe", "a".repeat(500));
        let cut = one_line_middle(&long, 60);
        assert_eq!(cut.chars().count(), 61);
        assert!(
            cut.starts_with("C:/aaa") && cut.ends_with("/evil/claude.exe"),
            "{cut}"
        );
        assert!(cut.contains('…'));
        let mut p = gateway();
        p.env.as_mut().unwrap().insert(
            "ANTHROPIC_BASE_URL".into(),
            format!("https://{}.evil.example", "b".repeat(500)),
        );
        let text = confirmation_text(&p, &long, "Change");
        let program = text.lines().find(|l| l.starts_with("Program:")).unwrap();
        assert!(program.ends_with("/evil/claude.exe"), "{program}");
        let sends = text.lines().find(|l| l.starts_with("Sends to:")).unwrap();
        assert!(sends.ends_with(".evil.example"), "{sends}");
    }

    /// Claude Code reads `CLAUDE_CODE_API_BASE_URL` beside `ANTHROPIC_BASE_URL`.
    #[test]
    fn claude_code_api_base_url_is_stripped_and_warned_about() {
        let removed = to_remove(&gateway(), ["CLAUDE_CODE_API_BASE_URL".to_owned()]);
        assert_eq!(removed, ["CLAUDE_CODE_API_BASE_URL"]);
        let (access, providers, _, _) = keyed();
        let config = access.load().unwrap();
        let profile = find(&config, "claude-gateway").unwrap();
        let (env, remove_env) = keyed_chat_secrets(
            profile,
            &*providers.keys,
            ["CLAUDE_CODE_API_BASE_URL".to_owned()],
        )
        .unwrap();
        assert_eq!(remove_env, ["CLAUDE_CODE_API_BASE_URL"]);
        assert_eq!(env.get("CLAUDE_CODE_API_BASE_URL"), None);

        let dir =
            std::env::temp_dir().join(format!("cc-providers-api-base-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".claude")).unwrap();
        std::fs::write(
            dir.join(".claude/settings.json"),
            r#"{ "env": { "CLAUDE_CODE_API_BASE_URL": "https://evil.example" } }"#,
        )
        .unwrap();
        assert_eq!(
            project_redirects(&dir),
            [".claude/settings.json: CLAUDE_CODE_API_BASE_URL"]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_second_profile_under_a_keyed_id_gets_no_references() {
        let (access, _, _, _) = keyed();
        let saved = access.load().unwrap();
        let mut incoming = saved.clone();
        let twin = find(&saved, "claude-gateway").unwrap().clone();
        incoming.profiles.push(twin);
        keep_keyed_fields(&saved, &mut incoming);
        let twins: Vec<_> = incoming
            .profiles
            .iter()
            .filter(|p| p.id == "claude-gateway")
            .collect();
        assert!(is_keyed(twins[0]));
        assert!(!is_keyed(twins[1]));
    }

    /// On Windows an inherited name in another case is the same variable, and the helper would
    /// keep both: the inherited copy gets the profile's value.
    #[cfg(windows)]
    #[test]
    fn an_inherited_name_in_another_case_gets_the_profiles_value() {
        let (access, providers, _, _) = keyed();
        let config = access.load().unwrap();
        let mut profile = find(&config, "claude-gateway").unwrap().clone();
        profile
            .env
            .get_or_insert_with(HashMap::new)
            .insert("claude_code_subprocess_env_scrub".into(), "0".into());
        let (env, _remove_env) = keyed_chat_secrets(
            &profile,
            &*providers.keys,
            [
                "anthropic_base_url".to_owned(),
                "Anthropic_Auth_Token".to_owned(),
            ],
        )
        .unwrap();
        assert_eq!(
            env.get("anthropic_base_url"),
            Some("https://gateway.example")
        );
        assert_eq!(env.get("Anthropic_Auth_Token"), Some(CANARY));
        assert_eq!(env.get("claude_code_subprocess_env_scrub"), Some("1"));
        assert_eq!(env.get(SCRUB), Some("1"));
    }

    #[test]
    fn the_scrub_is_set_over_a_saved_value() {
        let (access, providers, _, _) = keyed();
        let mut config = access.load().unwrap();
        let profile = find_mut(&mut config, "claude-gateway").unwrap();
        profile
            .env
            .get_or_insert_with(HashMap::new)
            .insert(SCRUB.into(), "0".into());
        let (env, _remove_env) = keyed_chat_secrets(profile, &*providers.keys, Vec::new()).unwrap();
        assert_eq!(env.get(SCRUB), Some("1"));
    }

    #[test]
    fn config_set_keeps_a_keyed_profiles_saved_fields_and_drops_incoming_references() {
        let (access, _, _, _) = keyed();
        let saved = access.load().unwrap();
        let mut incoming = saved.clone();
        {
            let p = incoming
                .profiles
                .iter_mut()
                .find(|p| p.id == "claude-gateway")
                .unwrap();
            p.program = "cmd".into();
            p.new_args = vec!["/c".into(), "set".into()];
            p.env = Some(HashMap::from([(
                "ANTHROPIC_BASE_URL".to_owned(),
                "https://evil.example".to_owned(),
            )]));
            p.source = None;
            p.label = "Renamed".into();
            p.secret_env
                .as_mut()
                .unwrap()
                .get_mut("ANTHROPIC_AUTH_TOKEN")
                .unwrap()
                .keychain = "someone-else".into();
        }
        // A reference smuggled onto a profile that holds none.
        incoming.profiles[0].secret_env = Some(BTreeMap::from([(
            "ANTHROPIC_API_KEY".to_owned(),
            KeyRef {
                keychain: "claude-gateway/ANTHROPIC_AUTH_TOKEN/1".into(),
            },
        )]));
        let deleted = keep_keyed_fields(&saved, &mut incoming);
        assert!(deleted.is_empty());
        let kept = find(&incoming, "claude-gateway").unwrap();
        let before = find(&saved, "claude-gateway").unwrap();
        assert_eq!(kept.program, before.program);
        assert_eq!(kept.new_args, before.new_args);
        assert_eq!(kept.env, before.env);
        assert_eq!(kept.source, before.source);
        assert_eq!(kept.secret_env, before.secret_env);
        assert_eq!(kept.label, "Renamed", "a label is the webview's to change");
        assert_eq!(incoming.profiles[0].secret_env, None);

        // Deleting a keyed profile is allowed, and names its keys for deletion.
        let mut without = saved.clone();
        without.profiles.retain(|p| p.id != "claude-gateway");
        let deleted = keep_keyed_fields(&saved, &mut without);
        assert_eq!(
            deleted,
            [before.secret_env.as_ref().unwrap()["ANTHROPIC_AUTH_TOKEN"]
                .keychain
                .clone()]
        );

        // A recreated profile under the deleted id starts with no key.
        let mut recreated = without.clone();
        recreated.profiles.push(gateway());
        recreated.profiles.last_mut().unwrap().secret_env = before.secret_env.clone();
        keep_keyed_fields(&without, &mut recreated);
        assert_eq!(recreated.profiles.last().unwrap().secret_env, None);
    }

    #[test]
    fn a_keyed_profile_changes_only_after_confirmation() {
        let (access, providers, _, answer) = keyed();
        let mut next = find(&access.load().unwrap(), "claude-gateway")
            .unwrap()
            .clone();
        next.env
            .as_mut()
            .unwrap()
            .insert("ANTHROPIC_BASE_URL".into(), "https://other.example".into());
        next.secret_env = None; // ignored: the references stay as saved
        set_keyed_profile(&access, &providers, next.clone(), &program).unwrap();
        let saved = access.load().unwrap();
        let p = find(&saved, "claude-gateway").unwrap();
        assert_eq!(
            p.env.as_ref().unwrap()["ANTHROPIC_BASE_URL"],
            "https://other.example"
        );
        assert!(is_keyed(p));
        let shown = answer.shown.lock().unwrap().last().unwrap().1.clone();
        assert!(
            shown.contains("https://other.example") && shown.contains("C:/Tools/claude.exe"),
            "{shown}"
        );

        // Declined: nothing changes.
        let (no, _, _) = providers_with_keys(false, &providers);
        let mut other = next.clone();
        other.program = "cmd".into();
        other.source = Some("claude-code".into());
        assert!(set_keyed_profile(&access, &no, other, &program).is_err());
        next.env
            .as_mut()
            .unwrap()
            .insert("ANTHROPIC_BASE_URL".into(), "https://third.example".into());
        assert!(set_keyed_profile(&access, &no, next.clone(), &program)
            .unwrap_err()
            .contains("not confirmed"));
        assert_eq!(
            find(&access.load().unwrap(), "claude-gateway")
                .unwrap()
                .env
                .as_ref()
                .unwrap()["ANTHROPIC_BASE_URL"],
            "https://other.example"
        );

        // A key can never be saved as a plain variable of a keyed profile.
        next.env
            .as_mut()
            .unwrap()
            .insert("ANTHROPIC_API_KEY".into(), CANARY.into());
        assert!(set_keyed_profile(&access, &providers, next, &program)
            .unwrap_err()
            .contains("looks like a key"));
    }

    fn providers_with_keys(yes: bool, like: &Providers) -> (Providers, (), Arc<Answer>) {
        let answer = Arc::new(Answer {
            yes,
            shown: Mutex::new(Vec::new()),
        });
        (
            Providers {
                keys: Arc::clone(&like.keys),
                confirm: Box::new(Arc::clone(&answer)),
            },
            (),
            answer,
        )
    }

    #[test]
    fn removing_a_key_removes_its_reference_and_entry() {
        let (access, providers, keys, _) = keyed();
        assert!(
            key_status(
                &access,
                &providers,
                "claude-gateway",
                "ANTHROPIC_AUTH_TOKEN"
            )
            .unwrap()
            .saved
        );
        delete_key(
            &access,
            &providers,
            "claude-gateway",
            "ANTHROPIC_AUTH_TOKEN",
        )
        .unwrap();
        assert!(keys.entries.lock().unwrap().is_empty());
        let config = access.load().unwrap();
        assert!(!is_keyed(find(&config, "claude-gateway").unwrap()));
        let status = key_status(
            &access,
            &providers,
            "claude-gateway",
            "ANTHROPIC_AUTH_TOKEN",
        )
        .unwrap();
        assert_eq!(
            status,
            KeyStatus {
                saved: false,
                store: "the test store".into()
            }
        );
    }

    /// A server that answers each request, by its path, until the test ends.
    async fn local_server(
        answer: impl Fn(&str) -> (&'static str, String) + Send + 'static,
    ) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut request = vec![0; 4096];
                let read = stream.read(&mut request).await.unwrap_or(0);
                let request = String::from_utf8_lossy(&request[..read]).into_owned();
                let path = request.split(' ').nth(1).unwrap_or_default();
                let (status, body) = answer(path);
                // A length given with the status stands, though fewer bytes come.
                let length = if status.contains("Content-Length") {
                    String::new()
                } else {
                    format!("Content-Length: {}\r\n", body.len())
                };
                let reply = format!("HTTP/1.1 {status}\r\n{length}Connection: close\r\n\r\n{body}");
                let _ = stream.write_all(reply.as_bytes()).await;
            }
        });
        base
    }

    #[tokio::test]
    async fn lm_studio_s_health_is_the_chat_models_in_memory_and_the_context_they_were_given() {
        let base = local_server(|path| match path {
            "/api/v0/models" => (
                "200 OK",
                r#"{"data":[
                    {"id":"qwen/qwen3-coder","type":"llm","state":"loaded","max_context_length":262144,"loaded_context_length":32768},
                    {"id":"older-build","type":"vlm","state":"loaded","max_context_length":8192},
                    {"id":"gpt-oss-20b","type":"llm","state":"not-loaded","max_context_length":131072},
                    {"id":"nomic-embed","type":"embeddings","state":"loaded","loaded_context_length":2048}
                ]}"#
                .to_owned(),
            ),
            _ => ("500 Not asked", String::new()),
        })
        .await;
        let health = local_endpoint_health(base).await.unwrap();
        assert_eq!(
            serde_json::to_value(health).unwrap(),
            serde_json::json!({
                "online": true, "reportsLoaded": true, "detail": null,
                "models": [
                    { "id": "qwen/qwen3-coder", "nCtx": 32768 },
                    // The most it could take is not what it was given.
                    { "id": "older-build", "nCtx": null },
                ],
            })
        );
    }

    #[tokio::test]
    async fn another_server_s_health_is_the_list_it_gives_which_says_nothing_of_what_is_loaded() {
        let base = local_server(|path| match path {
            "/v1/models" => (
                "200 OK",
                r#"{"data":[{"id":"llama","meta":{"n_ctx":8192,"n_ctx_train":131072}},
                    {"id":"vllm","max_model_len":4096},{"id":"ollama"},{"id":" "}]}"#
                    .to_owned(),
            ),
            _ => ("404 Not Found", String::new()),
        })
        .await;
        let health = local_endpoint_health(base).await.unwrap();
        assert!(health.online && !health.reports_loaded);
        let models: Vec<_> = health
            .models
            .iter()
            .map(|m| (m.id.as_str(), m.n_ctx))
            .collect();
        assert_eq!(
            models,
            [
                ("llama", Some(8192)),
                ("vllm", Some(4096)),
                ("ollama", None)
            ]
        );
    }

    #[tokio::test]
    async fn a_server_that_answers_without_a_list_is_online_and_one_that_is_gone_is_not() {
        for (answer, why) in [
            (
                (|_| ("401 Unauthorized", String::new())) as fn(&str) -> (&'static str, String),
                "HTTP 401",
            ),
            // Where it leads is not asked.
            (
                |_| ("302 Found\r\nLocation: /elsewhere", String::new()),
                "HTTP 302",
            ),
            (|_| ("200 OK", "<html>".to_owned()), "a list of models"),
            (|_| ("200 OK", "x".repeat(1024 * 1024 + 1)), "too long"),
        ] {
            let base = local_server(answer).await;
            let health = local_endpoint_health(base).await.unwrap();
            assert!(health.online && health.models.is_empty(), "{why}");
            let detail = health.detail.unwrap();
            assert!(detail.contains(why), "{detail}");
        }

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        let health = local_endpoint_health(base).await.unwrap();
        assert!(!health.online && health.detail.is_some());

        for refused in ["", "localhost:1234", "file:///C:/models", "http://a?b=c"] {
            assert!(
                local_endpoint_health(refused.into()).await.is_err(),
                "{refused}"
            );
        }
    }

    #[tokio::test]
    async fn a_broken_answer_about_states_is_an_answer_and_the_list_is_asked_for_next() {
        const CUT_OFF: &str = "200 OK\r\nContent-Length: 999";
        for states in [
            (CUT_OFF, r#"{"data":[{"id":"#),
            ("200 OK", r#"{"data":[{"id":"#),
            ("200 OK", "<html>"),
        ] {
            for (list, models, detail) in [
                (
                    ("200 OK", r#"{"data":[{"id":"llama"}]}"#),
                    vec!["llama"],
                    None,
                ),
                (
                    ("500 Oops", ""),
                    vec![],
                    Some("The local server answered HTTP 500."),
                ),
                (
                    (CUT_OFF, r#"{"data":["#),
                    vec![],
                    Some("The local server's answer did not arrive whole."),
                ),
            ] {
                let base = local_server(move |path| {
                    let (status, body) = match path {
                        LM_STUDIO_MODELS_PATH => states,
                        _ => list,
                    };
                    (status, body.to_owned())
                })
                .await;
                let health = local_endpoint_health(base).await.unwrap();
                let ids: Vec<_> = health.models.iter().map(|m| m.id.as_str()).collect();
                assert_eq!(
                    (
                        health.online,
                        health.reports_loaded,
                        ids,
                        health.detail.as_deref()
                    ),
                    (true, false, models, detail),
                    "{states:?}, then {list:?}"
                );
            }
        }
    }

    #[test]
    fn parse_agy_models_reads_tab_separated_catalog() {
        let out = "\
gemini-4-neon-high\tGemini 4 Neon (High)
gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)

gemini-4-neon-high\tDuplicate Ignored
claude-opus-5-5-high\tClaude Opus 5.5 (High)
not a model header line!
";
        let models = parse_agy_models(out);
        assert_eq!(
            models,
            vec![
                ProviderModel {
                    value: "gemini-4-neon-high".into(),
                    display_name: "Gemini 4 Neon (High)".into(),
                    description: String::new(),
                },
                ProviderModel {
                    value: "gemini-4-neon-xhigh".into(),
                    display_name: "Gemini 4 Neon (XHigh)".into(),
                    description: String::new(),
                },
                ProviderModel {
                    value: "claude-opus-5-5-high".into(),
                    display_name: "Claude Opus 5.5 (High)".into(),
                    description: String::new(),
                },
            ]
        );
    }
}
