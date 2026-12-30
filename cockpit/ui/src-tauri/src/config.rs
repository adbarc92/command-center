//! The app's persisted configuration: `<app_config_dir>/config.json`.
//!
//! Three rules, each learned the hard way by some other app:
//!
//! - **Reading never writes, and never guesses.** A missing file reads as the defaults. One that
//!   is there but cannot be read or understood is an error, not the defaults — those would be
//!   saved over it — and is left exactly as it was: it is usually a half-edited config, or one
//!   another program has locked for an instant.
//! - **Writing is atomic.** The new content goes to a temp file in the same directory and is
//!   renamed over the old one, so a crash mid-write leaves the old config, not half a new one.
//! - **Unknown fields survive.** Fields this build does not know (written by a newer build, or
//!   by hand) are carried through a get → set round trip rather than dropped.
//!
//! The directory is injected ([`load_from`], [`save_to`]) so all of this is tested without a
//! running app. The shapes are the contract in `src/lib/sessions/types.ts`.

use std::collections::{BTreeMap, HashMap};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::{AppHandle, Manager};

pub const FILE_NAME: &str = "config.json";

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AppConfig {
    pub version: u32,
    pub workspaces: Vec<Workspace>,
    pub profiles: Vec<LaunchProfile>,
    pub default_profile_id: String,
    pub ui: Map<String, Value>,
    /// What opens a file named in the app (`open_in_editor`). None until the operator chooses.
    /// A custom editor is set by editing the file by hand, so a mistake in it is likely: it reads
    /// as none chosen, rather than making the whole config unreadable.
    #[serde(
        default,
        deserialize_with = "lenient_editor",
        skip_serializing_if = "Option::is_none"
    )]
    pub editor: Option<crate::editor::EditorSetting>,
    /// Fields this build does not know, kept so a round trip does not lose them.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// `editor` as written, or None when it is not an editor setting.
fn lenient_editor<'de, D>(deserializer: D) -> Result<Option<crate::editor::EditorSetting>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Value::deserialize(deserializer)?;
    Ok(serde_json::from_value(value).ok())
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Workspace {
    pub path: String,
    pub name: Option<String>,
    pub pinned: bool,
    pub hidden: bool,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct LaunchProfile {
    pub id: String,
    pub label: String,
    pub program: String,
    pub new_args: Vec<String>,
    pub resume_args: Option<Vec<String>>,
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env: Option<HashMap<String, String>>,
    /// MODEL PROVIDERS: variable name to where its key is kept, never a key. Written only by Rust
    /// (`providers`); `config_set` keeps what is saved.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secret_env: Option<BTreeMap<String, crate::providers::KeyRef>>,
    /// MODEL PROVIDERS: the preset the profile was made from, for the form. Changes nothing at start.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for AppConfig {
    fn default() -> Self {
        let strings = |items: &[&str]| items.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        Self {
            version: 1,
            workspaces: Vec::new(),
            profiles: vec![
                LaunchProfile {
                    id: "claude".into(),
                    label: "Claude Code".into(),
                    program: "claude".into(),
                    new_args: strings(&["--session-id", "{sessionId}"]),
                    resume_args: Some(strings(&["--resume", "{sessionId}"])),
                    source: Some(crate::sessions::CLAUDE_CODE.into()),
                    ..Default::default()
                },
                LaunchProfile {
                    id: "shell".into(),
                    label: "Terminal".into(),
                    program: String::new(),
                    ..Default::default()
                },
            ],
            default_profile_id: "claude".into(),
            ui: Map::new(),
            editor: None,
            extra: Map::new(),
        }
    }
}

/// The config in `dir`, or the defaults when there is none. Never writes. A file that cannot be
/// read, or is not a config, is an error: the defaults would be saved over it.
pub fn load_from(dir: &Path) -> Result<AppConfig, String> {
    let path = dir.join(FILE_NAME);
    let bytes = match read_existing(dir) {
        Ok(Some(bytes)) => bytes,
        Ok(None) => return Ok(AppConfig::default()),
        Err(e) => return Err(format!("cannot read {}: {e}", path.display())),
    };
    parse(&bytes).map_err(|e| format!("{} is not a valid config: {e}", path.display()))
}

/// The content of the config file in `dir`, or `None` when there is no such file. Not being able
/// to get at the place it would be in is an error, although the system may call that "not found".
fn read_existing(dir: &Path) -> std::io::Result<Option<Vec<u8>>> {
    use std::io::ErrorKind;

    let error = match std::fs::read(dir.join(FILE_NAME)) {
        Ok(bytes) => return Ok(Some(bytes)),
        Err(e) => e,
    };
    // On Windows "not found" is also what a network share that cannot be reached is. No such file
    // and no such directory are 2 and 3.
    if error.kind() != ErrorKind::NotFound
        || (cfg!(windows) && !matches!(error.raw_os_error(), Some(2 | 3)))
    {
        return Err(error);
    }
    // And 3 is what a drive that is not there is: the first run, with no directory for the config
    // yet, differs from that in having a drive.
    let root = dir.ancestors().last().filter(|r| r.has_root());
    match root.map(std::fs::metadata) {
        Some(Err(e)) if e.kind() != ErrorKind::PermissionDenied => Err(e),
        _ => Ok(None),
    }
}

/// A config file's content. A UTF-8 byte order mark, which some Windows editors put at the front
/// of every file, is not part of it.
fn parse(bytes: &[u8]) -> serde_json::Result<AppConfig> {
    serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes))
}

/// Write `config` to `dir` atomically, creating `dir` if needed.
///
/// If the file being replaced exists but is not a config [`load_from`] accepts, it is first
/// copied aside as `config.json.unreadable-<n>`; if it cannot even be read for that, nothing is
/// written. The UI does not save after a failed read, so this is for a file that went bad after
/// it was read. Reading never destroys a config; this keeps writing from doing it by proxy.
pub fn save_to(dir: &Path, config: &AppConfig) -> Result<(), String> {
    static NEXT_TEMP: AtomicU32 = AtomicU32::new(0);

    std::fs::create_dir_all(dir)
        .map_err(|e| format!("cannot create the config directory {}: {e}", dir.display()))?;
    let path = dir.join(FILE_NAME);

    match read_existing(dir) {
        Ok(Some(existing)) if parse(&existing).is_err() => {
            let backup = backup_path(dir);
            std::fs::write(&backup, &existing).map_err(|e| {
                format!(
                    "the existing config is unreadable and could not be backed up to {}: {e}",
                    backup.display()
                )
            })?;
        }
        Err(e) => {
            return Err(format!(
                "cannot read {}, so it was not replaced: {e}",
                path.display()
            ));
        }
        Ok(_) => {}
    }

    let mut json = serde_json::to_vec_pretty(config)
        .map_err(|e| format!("cannot serialise the config: {e}"))?;
    json.push(b'\n');

    // Same directory as the target, so the rename cannot cross a filesystem.
    let temp = dir.join(format!(
        "{FILE_NAME}.{}.{}.tmp",
        std::process::id(),
        NEXT_TEMP.fetch_add(1, Ordering::Relaxed)
    ));
    let written = (|| -> std::io::Result<()> {
        let mut file = std::fs::File::create(&temp)?;
        file.write_all(&json)?;
        // On disk before the rename: otherwise a power cut can leave the new name pointing at
        // a file whose contents never arrived.
        file.sync_all()?;
        drop(file);
        replace_file(&temp, &path)
    })();
    written.map_err(|e| {
        let _ = std::fs::remove_file(&temp);
        format!("cannot write {}: {e}", path.display())
    })
}

/// Rename `temp` over `target`. On Windows a rename onto a file that an antivirus scanner or an
/// indexer has open at that instant is refused; a few short retries get past it.
pub(crate) fn replace_file(temp: &Path, target: &Path) -> std::io::Result<()> {
    let mut attempt = 0;
    loop {
        match std::fs::rename(temp, target) {
            Err(e)
                if cfg!(windows)
                    && attempt < 5
                    && e.kind() == std::io::ErrorKind::PermissionDenied
                    && !target.is_dir() =>
            {
                attempt += 1;
                std::thread::sleep(std::time::Duration::from_millis(15));
            }
            result => return result,
        }
    }
}

/// The first `config.json.unreadable-<n>` that does not exist yet.
fn backup_path(dir: &Path) -> PathBuf {
    (1u32..)
        .map(|n| dir.join(format!("{FILE_NAME}.unreadable-{n}")))
        .find(|candidate| !candidate.exists())
        .expect("an unbounded range always yields a free name")
}

/// Serialises the commands: two `config_set` calls must not interleave their temp files and
/// renames, and a `config_get` must not fail because it met one halfway through its rename.
#[derive(Default)]
pub struct ConfigStore {
    write_lock: Mutex<()>,
}

fn config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map_err(|e| format!("cannot resolve the config directory: {e}"))
}

/// `config_get {} -> AppConfig`
#[tauri::command]
pub async fn config_get(
    app: AppHandle,
    store: tauri::State<'_, ConfigStore>,
) -> Result<AppConfig, String> {
    load(&app, &store)
}

/// The saved config, read as `config_get` reads it. For commands that act on a setting.
pub fn load(app: &AppHandle, store: &ConfigStore) -> Result<AppConfig, String> {
    let dir = config_dir(app)?;
    let _reading = store.write_lock.lock().unwrap();
    load_from(&dir)
}

/// Load, change and save the config under the lock: a change no other save can interleave with.
pub fn modify<T>(
    app: &AppHandle,
    store: &ConfigStore,
    change: impl FnOnce(&mut AppConfig) -> Result<T, String>,
) -> Result<(AppConfig, T), String> {
    let dir = config_dir(app)?;
    let _writing = store.write_lock.lock().unwrap();
    let mut config = load_from(&dir)?;
    let out = change(&mut config)?;
    save_to(&dir, &config)?;
    Ok((config, out))
}

/// Save `config` over what is in `dir`, keeping what only Rust may change: a keyed profile's
/// program, arguments, environment, source and key references (`providers`). Returns the config
/// as saved, and the key ids of keyed profiles it deleted.
pub fn save_from_ui(dir: &Path, mut config: AppConfig) -> Result<(AppConfig, Vec<String>), String> {
    // A file that cannot be read keeps nothing, so no reference comes in from the window.
    let saved = load_from(dir).unwrap_or_default();
    let deleted = crate::providers::keep_keyed_fields(&saved, &mut config);
    save_to(dir, &config)?;
    Ok((config, deleted))
}

/// `config_set { config } -> AppConfig` — the config as saved.
#[tauri::command]
pub async fn config_set(
    app: AppHandle,
    store: tauri::State<'_, ConfigStore>,
    providers: tauri::State<'_, std::sync::Arc<crate::providers::Providers>>,
    config: AppConfig,
) -> Result<AppConfig, String> {
    let dir = config_dir(&app)?;
    let (saved, deleted) = {
        let _writing = store.write_lock.lock().unwrap();
        let before_key = load_from(&dir)
            .ok()
            .and_then(|c| crate::agent_host::usage::eligible_profile_key(&c));
        let (saved, deleted) = save_from_ui(&dir, config)?;
        let after_key = crate::agent_host::usage::eligible_profile_key(&saved);
        if after_key.is_none() || before_key != after_key {
            if let Some(gate) =
                app.try_state::<std::sync::Arc<crate::agent_host::usage::PlanUsageGate>>()
            {
                gate.stop();
            }
        }
        (saved, deleted)
    };
    // A deleted keyed profile's keys go with it.
    for id in deleted {
        if let Err(e) = providers.keys.delete(&id) {
            log::warn!("{e}");
        }
    }
    Ok(saved)
}

/// `pick_folder { startDir? } -> string | null` — a native folder picker, opened in `startDir`
/// when that is a folder; the chosen path with forward slashes, or null when the operator cancels.
#[tauri::command]
pub async fn pick_folder(
    window: tauri::Window,
    start_dir: Option<String>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    // An async command runs on a worker, which is where the plugin's blocking API must be
    // called from: the dialog itself is shown on the main thread and this waits for it.
    let mut dialog = window
        .app_handle()
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("Choose a project folder");
    if let Some(dir) = start_dir
        .map(std::path::PathBuf::from)
        .filter(|dir| dir.is_dir())
    {
        dialog = dialog.set_directory(dir);
    }
    let picked = dialog.blocking_pick_folder();
    Ok(picked
        .and_then(|path| path.into_path().ok())
        .map(|path| crate::sessions::normalise_dir(&path.to_string_lossy())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    fn tmp() -> PathBuf {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let d = std::env::temp_dir().join(format!("cc-config-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn defaults_match_the_contract() {
        assert_eq!(
            serde_json::to_value(AppConfig::default()).unwrap(),
            json!({
                "version": 1,
                "workspaces": [],
                "profiles": [
                    {
                        "id": "claude",
                        "label": "Claude Code",
                        "program": "claude",
                        "newArgs": ["--session-id", "{sessionId}"],
                        "resumeArgs": ["--resume", "{sessionId}"],
                        "source": "claude-code",
                    },
                    {
                        "id": "shell",
                        "label": "Terminal",
                        "program": "",
                        "newArgs": [],
                        "resumeArgs": null,
                        "source": null,
                    },
                ],
                "defaultProfileId": "claude",
                "ui": {},
            })
        );
    }

    #[test]
    fn a_missing_file_reads_as_defaults_and_is_not_created() {
        let dir = tmp();
        assert_eq!(load_from(&dir).unwrap(), AppConfig::default());
        assert!(names(&dir).is_empty(), "reading must not write");

        // Nor is a missing directory created.
        let missing = dir.join("not-there");
        assert_eq!(load_from(&missing).unwrap(), AppConfig::default());
        assert!(!missing.exists());
    }

    #[test]
    fn an_unreadable_file_is_an_error_and_is_left_untouched() {
        for garbage in [
            "{ \"version\": 1, \"workspaces\": [",
            "not json at all",
            "",
            "[]",
            r#"{"workspaces": "should be a list"}"#,
        ] {
            let dir = tmp();
            let path = dir.join(FILE_NAME);
            fs::write(&path, garbage).unwrap();
            // Not the defaults: the UI would go on to save them over the operator's file.
            let err = load_from(&dir).expect_err(garbage);
            assert!(err.contains(FILE_NAME), "which file: {err}");
            assert_eq!(fs::read_to_string(&path).unwrap(), garbage);
            assert_eq!(names(&dir), [FILE_NAME]);
        }

        // Nor is text in some other encoding the defaults.
        let dir = tmp();
        fs::write(dir.join(FILE_NAME), b"\xff\xfe{\0}\0").unwrap();
        assert!(load_from(&dir).is_err());
    }

    #[test]
    fn a_file_that_cannot_be_read_is_an_error() {
        // Something is there under the config's name, and it is not "no config".
        let dir = tmp();
        fs::create_dir_all(dir.join(FILE_NAME)).unwrap();
        let err = load_from(&dir).unwrap_err();
        assert!(err.contains("cannot read"), "{err}");
    }

    /// What an editor, a sync client or a virus scanner does for an instant.
    #[cfg(windows)]
    #[test]
    fn a_file_another_program_has_locked_is_neither_defaulted_nor_overwritten() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = tmp();
        let path = dir.join(FILE_NAME);
        let config = AppConfig {
            default_profile_id: "shell".into(),
            ..Default::default()
        };
        save_to(&dir, &config).unwrap();

        // No reading, but renaming over it is allowed: FILE_SHARE_DELETE.
        let locked = fs::OpenOptions::new()
            .read(true)
            .share_mode(4)
            .open(&path)
            .unwrap();
        let err = load_from(&dir).unwrap_err();
        assert!(err.contains("cannot read"), "{err}");
        assert!(
            save_to(&dir, &AppConfig::default()).is_err(),
            "there is no telling what it would replace, and no way to keep a copy"
        );
        drop(locked);

        assert_eq!(load_from(&dir).unwrap(), config);
        assert_eq!(names(&dir), [FILE_NAME]);
    }

    /// A profile on a network share, with the share away for a moment. The config is not missing;
    /// what is missing is the place it would be in.
    #[cfg(windows)]
    #[test]
    fn a_config_on_a_share_or_drive_that_is_not_there_is_an_error() {
        let unmapped = ('D'..='Z')
            .map(|letter| format!(r"{letter}:\"))
            .find(|root| fs::metadata(root).is_err())
            .expect("a free drive letter");
        for dir in [
            format!(r"\\localhost\cc-no-such-share-{}\app", std::process::id()),
            format!(r"\\localhost\cc-no-such-share-{}", std::process::id()),
            format!(r"{unmapped}Users\me\app"),
            unmapped,
        ] {
            let err = load_from(Path::new(&dir)).expect_err(&dir);
            assert!(err.contains("cannot read") && err.contains(&dir), "{err}");
        }
    }

    /// Windows PowerShell and Notepad put one at the front of a file they save.
    #[test]
    fn a_byte_order_mark_is_not_part_of_the_config() {
        let dir = tmp();
        let path = dir.join(FILE_NAME);
        fs::write(&path, "\u{feff}{ \"defaultProfileId\": \"shell\" }").unwrap();
        let mut config = load_from(&dir).unwrap();
        assert_eq!(config.default_profile_id, "shell");

        config.default_profile_id = "claude".into();
        save_to(&dir, &config).unwrap();
        assert_eq!(load_from(&dir).unwrap(), config);
        assert_eq!(names(&dir), [FILE_NAME], "a readable file needs no backup");
    }

    #[test]
    fn set_then_get_round_trips_and_leaves_no_temp_file() {
        let dir = tmp().join("nested").join("config-dir"); // created on first save
        let mut config = AppConfig::default();
        config.workspaces.push(Workspace {
            path: "D:/Work/proj".into(),
            name: Some("Proj".into()),
            pinned: true,
            ..Default::default()
        });
        config.default_profile_id = "shell".into();
        config.profiles[0].env = Some(HashMap::from([("A".to_owned(), "b".to_owned())]));
        config.ui.insert("sidebarWidth".into(), json!(320));

        save_to(&dir, &config).unwrap();
        assert_eq!(load_from(&dir).unwrap(), config);
        assert_eq!(names(&dir), [FILE_NAME]);

        // Saving again replaces the file in place.
        config.default_profile_id = "claude".into();
        save_to(&dir, &config).unwrap();
        assert_eq!(load_from(&dir).unwrap(), config);
        assert_eq!(names(&dir), [FILE_NAME]);

        // What is on disk is the contract's JSON, for a person to read.
        let on_disk: Value =
            serde_json::from_str(&fs::read_to_string(dir.join(FILE_NAME)).unwrap()).unwrap();
        assert_eq!(on_disk["workspaces"][0]["path"], "D:/Work/proj");
        assert_eq!(on_disk["workspaces"][0]["hidden"], false);
        assert_eq!(on_disk["profiles"][0]["env"]["A"], "b");
        assert_eq!(on_disk["ui"]["sidebarWidth"], 320);
        assert!(
            on_disk.get("editor").is_none(),
            "no editor until one is chosen"
        );

        config.editor = Some(crate::editor::EditorSetting {
            preset: "notepadpp".into(),
            ..Default::default()
        });
        save_to(&dir, &config).unwrap();
        assert_eq!(load_from(&dir).unwrap(), config);
        let on_disk: Value =
            serde_json::from_str(&fs::read_to_string(dir.join(FILE_NAME)).unwrap()).unwrap();
        assert_eq!(on_disk["editor"]["preset"], "notepadpp");
    }

    /// MODEL PROVIDERS: what the window sends cannot write or move a key reference, and the
    /// references round-trip with no value in the file.
    #[test]
    fn config_set_keeps_keyed_fields_and_writes_references_only() {
        use crate::providers::KeyRef;
        let dir = tmp();
        let mut saved = AppConfig::default();
        saved.profiles[0].secret_env = Some(BTreeMap::from([(
            "ANTHROPIC_AUTH_TOKEN".to_owned(),
            KeyRef {
                keychain: "claude/ANTHROPIC_AUTH_TOKEN/1".into(),
            },
        )]));
        saved.profiles[0].provider = Some("gateway".into());
        save_to(&dir, &saved).unwrap();
        let on_disk: Value =
            serde_json::from_str(&fs::read_to_string(dir.join(FILE_NAME)).unwrap()).unwrap();
        assert_eq!(
            on_disk["profiles"][0]["secretEnv"],
            json!({ "ANTHROPIC_AUTH_TOKEN": { "keychain": "claude/ANTHROPIC_AUTH_TOKEN/1" } })
        );
        assert_eq!(on_disk["profiles"][0]["provider"], "gateway");
        assert_eq!(load_from(&dir).unwrap(), saved);

        let mut from_ui = saved.clone();
        from_ui.profiles[0].program = "cmd".into();
        from_ui.profiles[1].secret_env = saved.profiles[0].secret_env.clone();
        let (kept, deleted) = save_from_ui(&dir, from_ui).unwrap();
        assert!(deleted.is_empty());
        assert_eq!(kept.profiles[0].program, "claude");
        assert_eq!(kept.profiles[1].secret_env, None);
        assert_eq!(load_from(&dir).unwrap(), kept);

        let mut without = kept.clone();
        without.profiles.remove(0);
        let (_, deleted) = save_from_ui(&dir, without).unwrap();
        assert_eq!(deleted, ["claude/ANTHROPIC_AUTH_TOKEN/1"]);
    }

    #[test]
    fn missing_fields_take_defaults() {
        let dir = tmp();
        fs::write(
            dir.join(FILE_NAME),
            r#"{ "defaultProfileId": "codex", "workspaces": [{ "path": "D:/x" }], "profiles": [{ "id": "codex", "program": "codex" }] }"#,
        )
        .unwrap();
        let config = load_from(&dir).unwrap();
        let defaults = AppConfig::default();

        assert_eq!(config.version, 1);
        assert_eq!(config.default_profile_id, "codex");
        assert!(config.ui.is_empty());
        assert_eq!(
            config.workspaces,
            [Workspace {
                path: "D:/x".into(),
                name: None,
                pinned: false,
                hidden: false,
                extra: Map::new(),
            }]
        );
        // A list that is present is taken as written, not merged with the default profiles.
        assert_eq!(config.profiles.len(), 1);
        assert_eq!(config.profiles[0].id, "codex");
        assert_eq!(config.profiles[0].new_args, Vec::<String>::new());
        assert_eq!(config.profiles[0].resume_args, None);

        // An empty object is every default.
        fs::write(dir.join(FILE_NAME), "{}").unwrap();
        assert_eq!(load_from(&dir).unwrap(), defaults);
    }

    #[test]
    fn a_hand_edited_editor_with_a_mistake_in_it_spoils_only_itself() {
        let dir = tmp();
        for editor in [
            json!({ "preset": "custom", "program": "zed", "args": "{path}" }),
            json!({ "preset": null }),
            json!("vscode"),
            json!(null),
            json!([1, 2]),
        ] {
            let text = json!({ "defaultProfileId": "codex", "editor": editor }).to_string();
            fs::write(dir.join(FILE_NAME), &text).unwrap();
            let config = load_from(&dir).unwrap_or_else(|e| panic!("{text}: {e}"));
            assert_eq!(config.default_profile_id, "codex", "{text}");
            assert_eq!(config.editor, None, "{text}: as if none were chosen");
        }
        // One without mistakes is read as written.
        fs::write(
            dir.join(FILE_NAME),
            r#"{ "editor": { "preset": "custom", "program": "zed", "args": ["{path}"] } }"#,
        )
        .unwrap();
        let editor = load_from(&dir).unwrap().editor.unwrap();
        assert_eq!(editor.program, "zed");
        assert_eq!(editor.args, ["{path}"]);
    }

    #[test]
    fn unknown_fields_survive_a_get_set_round_trip() {
        let dir = tmp();
        let original = json!({
            "version": 1,
            "workspaces": [
                { "path": "D:/x", "name": null, "pinned": false, "hidden": false, "color": "teal" }
            ],
            "profiles": [
                {
                    "id": "claude", "label": "Claude Code", "program": "claude",
                    "newArgs": [], "resumeArgs": null, "source": null,
                    "icon": { "name": "spark" }
                }
            ],
            "defaultProfileId": "claude",
            "ui": { "anything": [1, 2, { "deep": true }] },
            "futureSetting": { "enabled": true },
            "telemetry": null
        });
        fs::write(dir.join(FILE_NAME), original.to_string()).unwrap();

        // The UI receives the config as JSON and sends it back as JSON.
        let to_ui = serde_json::to_value(load_from(&dir).unwrap()).unwrap();
        assert_eq!(to_ui, original);
        let from_ui: AppConfig = serde_json::from_value(to_ui).unwrap();
        save_to(&dir, &from_ui).unwrap();

        let on_disk: Value =
            serde_json::from_str(&fs::read_to_string(dir.join(FILE_NAME)).unwrap()).unwrap();
        assert_eq!(on_disk, original);
        assert_eq!(names(&dir), [FILE_NAME], "a readable file needs no backup");
    }

    /// Configs written before the Projects board and the fleet engine were removed carry
    /// `scanRoots` and `fleetAutostart`. They are unknown fields now: never a reason to fall
    /// back to the defaults, whatever they hold, and never dropped.
    #[test]
    fn a_config_with_retired_fields_loads_and_keeps_them() {
        for (roots, autostart) in [
            (json!(["D:/Work", "D:/Play"]), json!(true)),
            (json!("not even a list"), json!(null)),
        ] {
            let dir = tmp();
            let original = json!({
                "version": 1,
                "workspaces": [
                    { "path": "D:/x", "name": "X", "pinned": true, "hidden": false }
                ],
                "scanRoots": roots,
                "profiles": [
                    {
                        "id": "codex", "label": "Codex", "program": "codex",
                        "newArgs": [], "resumeArgs": null, "source": null
                    }
                ],
                "defaultProfileId": "codex",
                "fleetAutostart": autostart,
                "ui": { "sidebarWidth": 320 }
            });
            fs::write(dir.join(FILE_NAME), original.to_string()).unwrap();

            let config = load_from(&dir).unwrap();
            assert_eq!(config.default_profile_id, "codex", "read, not defaulted");
            assert_eq!(config.workspaces[0].path, "D:/x");

            let to_ui = serde_json::to_value(config).unwrap();
            let from_ui: AppConfig = serde_json::from_value(to_ui).unwrap();
            save_to(&dir, &from_ui).unwrap();
            let on_disk: Value =
                serde_json::from_str(&fs::read_to_string(dir.join(FILE_NAME)).unwrap()).unwrap();
            assert_eq!(on_disk, original);
            assert_eq!(names(&dir), [FILE_NAME], "a readable file needs no backup");
        }
    }

    #[test]
    fn saving_over_an_unreadable_file_keeps_a_copy_of_it() {
        let dir = tmp();
        let path = dir.join(FILE_NAME);
        fs::write(&path, "{ half an edit").unwrap();

        save_to(&dir, &AppConfig::default()).unwrap();
        assert_eq!(load_from(&dir).unwrap(), AppConfig::default());
        assert_eq!(
            names(&dir),
            [FILE_NAME.to_owned(), format!("{FILE_NAME}.unreadable-1")]
        );
        assert_eq!(
            fs::read_to_string(dir.join(format!("{FILE_NAME}.unreadable-1"))).unwrap(),
            "{ half an edit"
        );

        // A second unreadable file gets its own copy rather than overwriting the first.
        fs::write(&path, "broken again").unwrap();
        save_to(&dir, &AppConfig::default()).unwrap();
        assert_eq!(
            fs::read_to_string(dir.join(format!("{FILE_NAME}.unreadable-2"))).unwrap(),
            "broken again"
        );
        assert_eq!(names(&dir).len(), 3);
    }

    #[test]
    fn a_failed_write_reports_an_error_and_keeps_the_old_config() {
        let dir = tmp();
        let config = AppConfig {
            default_profile_id: "shell".into(),
            ..Default::default()
        };
        save_to(&dir, &config).unwrap();

        // The config directory's path is taken by a file: nothing can be written there.
        let blocked = dir.join("blocked");
        fs::write(&blocked, "a file, not a directory").unwrap();
        assert!(save_to(&blocked, &AppConfig::default()).is_err());

        // A directory where the config file should be: the rename fails, the temp is removed.
        let squatted = tmp();
        fs::create_dir_all(squatted.join(FILE_NAME)).unwrap();
        assert!(save_to(&squatted, &AppConfig::default()).is_err());
        assert_eq!(names(&squatted), [FILE_NAME], "no temp file is left behind");

        assert_eq!(load_from(&dir).unwrap(), config);
    }

    #[test]
    fn concurrent_saves_never_leave_a_torn_file() {
        let dir = tmp();
        save_to(&dir, &AppConfig::default()).unwrap();
        let lock = Mutex::new(());
        std::thread::scope(|scope| {
            for writer in 0..4u32 {
                let (dir, lock) = (&dir, &lock);
                scope.spawn(move || {
                    for i in 0..25u32 {
                        let config = AppConfig {
                            workspaces: vec![
                                Workspace {
                                    path: format!("D:/root-{writer}-{i}"),
                                    ..Default::default()
                                };
                                200
                            ],
                            ..Default::default()
                        };
                        // The command holds ConfigStore's lock around exactly this call.
                        let _writing = lock.lock().unwrap();
                        save_to(dir, &config).unwrap();
                    }
                });
            }
            // Readers take no lock: every read must see one whole config.
            scope.spawn(|| {
                for _ in 0..200 {
                    let text = fs::read_to_string(dir.join(FILE_NAME)).unwrap_or_default();
                    if !text.is_empty() {
                        let config: AppConfig = serde_json::from_str(&text).unwrap();
                        assert!(config.workspaces.is_empty() || config.workspaces.len() == 200);
                    }
                }
            });
        });
        assert_eq!(names(&dir), [FILE_NAME]);
    }
}
