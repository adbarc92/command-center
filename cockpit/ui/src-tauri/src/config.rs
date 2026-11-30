//! The app's persisted configuration: `<app_config_dir>/config.json`.
//!
//! Three rules, each learned the hard way by some other app:
//!
//! - **Reading never writes.** A missing or unreadable file reads as the defaults, and the file
//!   is left exactly as it was — an unreadable config is usually a half-edited one.
//! - **Writing is atomic.** The new content goes to a temp file in the same directory and is
//!   renamed over the old one, so a crash mid-write leaves the old config, not half a new one.
//! - **Unknown fields survive.** Fields this build does not know (written by a newer build, or
//!   by hand) are carried through a get → set round trip rather than dropped.
//!
//! The directory is injected ([`load_from`], [`save_to`]) so all of this is tested without a
//! running app. The shapes are the contract in `src/lib/sessions/types.ts`.

use std::collections::HashMap;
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
    /// Fields this build does not know, kept so a round trip does not lose them.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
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
            extra: Map::new(),
        }
    }
}

/// The config in `dir`, or the defaults when there is none or it cannot be read. Never writes.
pub fn load_from(dir: &Path) -> AppConfig {
    let path = dir.join(FILE_NAME);
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) => {
            if e.kind() != std::io::ErrorKind::NotFound {
                log::warn!(
                    "config: cannot read {}: {e}; using defaults",
                    path.display()
                );
            }
            return AppConfig::default();
        }
    };
    match serde_json::from_str(&text) {
        Ok(config) => config,
        Err(e) => {
            log::warn!(
                "config: {} is not a valid config ({e}); using defaults and leaving the file alone",
                path.display()
            );
            AppConfig::default()
        }
    }
}

/// Write `config` to `dir` atomically, creating `dir` if needed.
///
/// If the file being replaced exists but could not have been read by [`load_from`] — so the UI
/// was shown defaults and is now saving them over it — the old file is first copied aside as
/// `config.json.unreadable-<n>`. Reading never destroys a config; this keeps writing from
/// doing it by proxy.
pub fn save_to(dir: &Path, config: &AppConfig) -> Result<(), String> {
    static NEXT_TEMP: AtomicU32 = AtomicU32::new(0);

    std::fs::create_dir_all(dir)
        .map_err(|e| format!("cannot create the config directory {}: {e}", dir.display()))?;
    let path = dir.join(FILE_NAME);

    if let Ok(existing) = std::fs::read(&path) {
        if serde_json::from_slice::<AppConfig>(&existing).is_err() {
            let backup = backup_path(dir);
            std::fs::write(&backup, &existing).map_err(|e| {
                format!(
                    "the existing config is unreadable and could not be backed up to {}: {e}",
                    backup.display()
                )
            })?;
        }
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
fn replace_file(temp: &Path, target: &Path) -> std::io::Result<()> {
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

/// Serialises writers: two `config_set` calls must not interleave their temp files and renames.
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
pub async fn config_get(app: AppHandle) -> Result<AppConfig, String> {
    Ok(config_dir(&app)
        .map(|dir| load_from(&dir))
        .unwrap_or_default())
}

/// `config_set { config }`
#[tauri::command]
pub async fn config_set(
    app: AppHandle,
    store: tauri::State<'_, ConfigStore>,
    config: AppConfig,
) -> Result<(), String> {
    let dir = config_dir(&app)?;
    let _writing = store.write_lock.lock().unwrap();
    save_to(&dir, &config)
}

/// `pick_folder {} -> string | null` — a native folder picker; the chosen path with forward
/// slashes, or null when the operator cancels.
#[tauri::command]
pub async fn pick_folder(window: tauri::Window) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    // An async command runs on a worker, which is where the plugin's blocking API must be
    // called from: the dialog itself is shown on the main thread and this waits for it.
    let picked = window
        .app_handle()
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("Choose a project folder")
        .blocking_pick_folder();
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
        assert_eq!(load_from(&dir), AppConfig::default());
        assert!(names(&dir).is_empty(), "reading must not write");

        // Nor is a missing directory created.
        let missing = dir.join("not-there");
        assert_eq!(load_from(&missing), AppConfig::default());
        assert!(!missing.exists());
    }

    #[test]
    fn an_unreadable_file_reads_as_defaults_and_is_left_untouched() {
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
            assert_eq!(load_from(&dir), AppConfig::default(), "for {garbage:?}");
            assert_eq!(fs::read_to_string(&path).unwrap(), garbage);
            assert_eq!(names(&dir), [FILE_NAME]);
        }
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
        assert_eq!(load_from(&dir), config);
        assert_eq!(names(&dir), [FILE_NAME]);

        // Saving again replaces the file in place.
        config.default_profile_id = "claude".into();
        save_to(&dir, &config).unwrap();
        assert_eq!(load_from(&dir), config);
        assert_eq!(names(&dir), [FILE_NAME]);

        // What is on disk is the contract's JSON, for a person to read.
        let on_disk: Value =
            serde_json::from_str(&fs::read_to_string(dir.join(FILE_NAME)).unwrap()).unwrap();
        assert_eq!(on_disk["workspaces"][0]["path"], "D:/Work/proj");
        assert_eq!(on_disk["workspaces"][0]["hidden"], false);
        assert_eq!(on_disk["profiles"][0]["env"]["A"], "b");
        assert_eq!(on_disk["ui"]["sidebarWidth"], 320);
    }

    #[test]
    fn missing_fields_take_defaults() {
        let dir = tmp();
        fs::write(
            dir.join(FILE_NAME),
            r#"{ "defaultProfileId": "codex", "workspaces": [{ "path": "D:/x" }], "profiles": [{ "id": "codex", "program": "codex" }] }"#,
        )
        .unwrap();
        let config = load_from(&dir);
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
        assert_eq!(load_from(&dir), defaults);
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
        let to_ui = serde_json::to_value(load_from(&dir)).unwrap();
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

            let config = load_from(&dir);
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
        assert_eq!(load_from(&dir), AppConfig::default());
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

        assert_eq!(load_from(&dir), config);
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
