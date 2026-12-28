//! Wrap & Roll: closes out a session by running `scripts/wrap-and-roll/wrap.mjs` in its folder, and
//! keeps a local record of how much friction the session had.
//!
//! The script does all the work on the repository's documents and is the only writer of them. It is
//! started directly, never through a shell, so nothing the operator types is read as a command.
//!
//! The record is `<app_data_dir>/session-friction.jsonl`, one line for each real wrap. It holds
//! counts, a model, a provider and the folder's own name: no path and nothing anyone wrote.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;

/// Where the script is, under a repository's root.
const SCRIPT: &str = "scripts/wrap-and-roll/wrap.mjs";
const FRICTION_FILE: &str = "session-friction.jsonl";
const PRIORITIES: [&str; 4] = ["P0", "P1", "P2", "P3"];
/// A model's or provider's name is cut here.
const MAX_NAME_CHARS: usize = 120;

/// `wrap_and_roll { request }`. The page's side is `src/lib/sessions/chat/wrap.ts`.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct WrapRequest {
    pub cwd: String,
    pub focus: Option<String>,
    /// Work-graph nodes to mark done.
    #[serde(default)]
    pub done: Vec<String>,
    pub pr: Option<u64>,
    /// With one, the script writes a handoff brief too.
    pub pause_title: Option<String>,
    pub priority: Option<String>,
    pub next: Option<String>,
    /// Plan only: nothing is written, the friction record included.
    pub dry_run: bool,
    pub friction: Option<SessionFriction>,
}

/// What the page counted in the session.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SessionFriction {
    pub model: Option<String>,
    pub provider: Option<String>,
    pub turns: u32,
    pub tool_calls: u32,
    pub tool_errors: u32,
    pub retries: u32,
    pub context_pct: Option<f32>,
}

/// One line of the record.
#[derive(Serialize)]
struct FrictionLine<'a> {
    /// Milliseconds since the epoch.
    ts: i64,
    repo: &'a str,
    friction: SessionFriction,
}

/// The folder to wrap, once the request is found to be sound.
fn validate(request: &WrapRequest) -> Result<PathBuf, String> {
    let raw = request.cwd.trim();
    if raw.is_empty() {
        return Err("The session's folder isn't there any more.".into());
    }
    let cwd = PathBuf::from(raw);
    if !cwd.is_absolute() {
        return Err("The session's folder must be an absolute path.".into());
    }
    // Before anything reads it: pass `home = None` so UNC/network roots on `cwd` itself are rejected.
    if crate::reach::walk(
        &cwd,
        None,
        &crate::reach::link_at,
        &crate::reach::is_network_drive,
    )
    .is_err()
    {
        return Err("The session's folder leads to another computer.".into());
    }
    if !cwd.exists() {
        return Err("The session's folder isn't there any more.".into());
    }
    if !cwd.is_dir() {
        return Err("The session's folder is not a folder.".into());
    }
    if let Some(priority) = &request.priority {
        if !PRIORITIES.contains(&priority.as_str()) {
            return Err("The priority must be P0, P1, P2 or P3.".into());
        }
    }
    Ok(cwd)
}

/// The app's own trusted wrap script, found at or above `starts`. Never loads code from `cwd`.
fn find_script(starts: &[PathBuf]) -> Option<PathBuf> {
    starts
        .iter()
        .flat_map(|start| start.ancestors())
        .map(|dir| dir.join(SCRIPT))
        .find(|script| script.is_file())
}

/// Where the app's own copy of the script is looked for: the source tree it was built from, and the
/// folder it runs from.
fn own_places() -> Vec<PathBuf> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf));
    std::iter::once(PathBuf::from(env!("CARGO_MANIFEST_DIR")))
        .chain(exe_dir)
        .collect()
}

/// The script's arguments. What the operator typed is given as `--name=value`: the script refuses a
/// value that starts with a dash when it is an argument of its own.
fn script_args(cwd: &Path, request: &WrapRequest) -> Vec<OsString> {
    let mut args: Vec<OsString> = vec!["--repo".into(), cwd.into(), "--json".into()];
    let mut given = |name: &str, value: Option<&str>| {
        if let Some(value) = value.map(str::trim).filter(|v| !v.is_empty()) {
            args.push(format!("--{name}={value}").into());
        }
    };
    let done: Vec<&str> = request
        .done
        .iter()
        .map(|id| id.trim())
        .filter(|id| !id.is_empty())
        .collect();
    given("focus", request.focus.as_deref());
    given("done", Some(&done.join(",")));
    given("pr", request.pr.map(|pr| pr.to_string()).as_deref());
    given("pause-title", request.pause_title.as_deref());
    given("priority", request.priority.as_deref());
    given("next", request.next.as_deref());
    if request.dry_run {
        args.push("--dry-run".into());
    }
    args
}

/// Runs the script to its end and returns what it printed. There is no deadline: stopped halfway
/// through its writes, it could not put the documents back.
fn run_script(script: &Path, args: &[OsString]) -> Result<Value, String> {
    let mut command = Command::new("node");
    command.arg(script).args(args).stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        /// Do not flash a console window for node.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let output = command.output().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "Node.js was not found on PATH.".to_string()
        } else {
            format!("Node.js could not be started: {e}")
        }
    })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let said = stderr.trim();
        return Err(if said.is_empty() {
            format!("The wrap script stopped with {}.", output.status)
        } else {
            said.strip_prefix("wrap: ").unwrap_or(said).to_string()
        });
    }
    serde_json::from_slice(&output.stdout)
        .map_err(|e| format!("The wrap script's answer could not be read: {e}"))
}

/// The folder's own name, without where it is.
fn repo_name(cwd: &Path) -> String {
    cwd.file_name()
        .map_or_else(|| "unknown".into(), |n| n.to_string_lossy().into_owned())
}

/// A model's or provider's name as it is recorded. A local server may name a model by its file: then
/// only the file's name is kept. A name such as `owner/model` stays whole.
fn plain_name(name: &str) -> String {
    let is_path = name.contains('\\')
        || name.contains(":/")
        || name.starts_with(['/', '~', '.'])
        || name.matches('/').count() > 1;
    let kept = if is_path {
        name.rsplit(['/', '\\'])
            .find(|part| !part.is_empty())
            .unwrap_or_default()
    } else {
        name
    };
    kept.chars().take(MAX_NAME_CHARS).collect()
}

/// Adds one line to the record in `data_dir`, which is made if it is not there.
fn append_friction(
    data_dir: &Path,
    ts: i64,
    repo: &str,
    friction: &SessionFriction,
) -> Result<(), String> {
    let line = FrictionLine {
        ts,
        repo,
        friction: SessionFriction {
            model: friction.model.as_deref().map(plain_name),
            provider: friction.provider.as_deref().map(plain_name),
            ..friction.clone()
        },
    };
    let mut text = serde_json::to_string(&line).map_err(|e| e.to_string())?;
    text.push('\n');
    std::fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(data_dir.join(FRICTION_FILE))
        // One write, so that two wraps at once do not mix their lines.
        .and_then(|mut file| file.write_all(text.as_bytes()))
        .map_err(|e| e.to_string())
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| i64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}

/// Adds to the `warnings` of the script's answer.
fn warn(result: &mut Value, warning: String) {
    if let Some(answer) = result.as_object_mut() {
        let warnings = answer
            .entry("warnings")
            .or_insert_with(|| Value::Array(Vec::new()));
        if let Some(warnings) = warnings.as_array_mut() {
            warnings.push(warning.into());
        }
    }
}

fn wrap(
    request: &WrapRequest,
    starts: &[PathBuf],
    data_dir: Result<PathBuf, String>,
) -> Result<Value, String> {
    let cwd = validate(request)?;
    let script = find_script(starts)
        .ok_or_else(|| format!("The wrap script ({SCRIPT}) was not found."))?;
    let mut result = run_script(&script, &script_args(&cwd, request))?;
    if result.get("dryRun").and_then(Value::as_bool) != Some(request.dry_run) {
        return Err("The wrap script answered with a different mode than requested.".into());
    }
    if let (false, Some(friction)) = (request.dry_run, &request.friction) {
        let recorded =
            data_dir.and_then(|dir| append_friction(&dir, now_ms(), &repo_name(&cwd), friction));
        // The documents are written by now: that must not be reported as a wrap that failed.
        if let Err(e) = recorded {
            warn(
                &mut result,
                format!("the session's friction was not recorded: {e}"),
            );
        }
    }
    Ok(result)
}

/// `wrap_and_roll { request } -> ` what the script printed.
#[tauri::command]
pub async fn wrap_and_roll(app: tauri::AppHandle, request: WrapRequest) -> Result<Value, String> {
    let data_dir = app.path().app_data_dir().map_err(|e| e.to_string());
    // It starts a process and waits for it.
    tauri::async_runtime::spawn_blocking(move || wrap(&request, &own_places(), data_dir))
        .await
        .map_err(|e| format!("The wrap failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;
    use tempfile::{tempdir, TempDir};

    /// Answers with the arguments it was given and the requested dryRun mode.
    const ECHO: &str = "const a = process.argv.slice(2); process.stdout.write(JSON.stringify({ args: a, dryRun: a.includes('--dry-run'), warnings: [] }));";

    fn put_script(root: &Path, text: &str) -> PathBuf {
        let path = root.join(SCRIPT);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, text).unwrap();
        path
    }

    fn request_in(cwd: &Path) -> WrapRequest {
        WrapRequest {
            cwd: cwd.to_string_lossy().into_owned(),
            ..WrapRequest::default()
        }
    }

    fn friction() -> SessionFriction {
        SessionFriction {
            model: Some("model-a".into()),
            provider: Some("provider-a".into()),
            turns: 3,
            tool_calls: 9,
            tool_errors: 2,
            retries: 1,
            context_pct: Some(42.9),
        }
    }

    fn lines_in(data: &Path) -> Vec<String> {
        fs::read_to_string(data.join(FRICTION_FILE))
            .unwrap_or_default()
            .lines()
            .map(str::to_owned)
            .collect()
    }

    fn has_node() -> bool {
        let found = crate::agent_host::find_node().is_some();
        if !found {
            eprintln!("node is not on PATH; skipped");
        }
        found
    }

    /// A repository folder, an app folder with the trusted `script`, and a folder for the app's data.
    fn world(script: &str) -> (TempDir, PathBuf, PathBuf, PathBuf) {
        let root = tempdir().unwrap();
        let (repo, app, data) = (
            root.path().join("alpha"),
            root.path().join("app"),
            root.path().join("data"),
        );
        fs::create_dir_all(&repo).unwrap();
        put_script(&app, script);
        (root, repo, app, data)
    }

    #[test]
    fn reads_the_request_as_the_page_sends_it() {
        let request: WrapRequest = serde_json::from_value(json!({
            "cwd": "C:/work/alpha", "focus": null, "done": ["A1"], "pr": 12, "pause_title": "Later",
            "priority": "P1", "next": null, "dry_run": true,
            "friction": { "model": null, "provider": null, "turns": 1, "tool_calls": 2,
                "tool_errors": 0, "retries": 0, "context_pct": 12.5 },
        }))
        .unwrap();
        assert_eq!(request.pr, Some(12));
        assert_eq!(request.pause_title.as_deref(), Some("Later"));
        assert!(request.dry_run);
        assert_eq!(request.friction.unwrap().tool_calls, 2);
    }

    #[test]
    fn refuses_a_folder_that_is_missing_relative_remote_or_a_file() {
        let root = tempdir().unwrap();
        let file = root.path().join("file.txt");
        fs::write(&file, "x").unwrap();
        assert!(validate(&request_in(root.path())).is_ok());
        assert!(validate(&request_in(Path::new(""))).is_err());
        assert!(validate(&request_in(Path::new("relative/repo"))).is_err());
        assert!(validate(&request_in(Path::new(r"\\attacker.invalid\share\proj"))).is_err());
        assert!(validate(&request_in(Path::new("//attacker.invalid/share/proj"))).is_err());
        assert!(validate(&request_in(&root.path().join("missing"))).is_err());
        assert!(validate(&request_in(&file)).is_err());
    }

    #[test]
    fn takes_only_the_four_priorities() {
        let root = tempdir().unwrap();
        let with = |priority: &str| {
            validate(&WrapRequest {
                priority: Some(priority.into()),
                ..request_in(root.path())
            })
        };
        for good in PRIORITIES {
            assert!(with(good).is_ok(), "{good}");
        }
        for bad in ["", "P4", "p1", "P1 --done=x"] {
            assert!(with(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn never_runs_a_script_from_the_target_repo() {
        let root = tempdir().unwrap();
        let (cwd, app) = (root.path().join("alpha"), root.path().join("app"));
        let start = app.join("cockpit").join("ui");
        fs::create_dir_all(&cwd).unwrap();
        fs::create_dir_all(&start).unwrap();
        let starts = [start];
        let of_app = put_script(&app, ECHO);
        let _untrusted = put_script(&cwd, "process.exit(99);");
        assert_eq!(find_script(&starts), Some(of_app));
        assert_eq!(find_script(&[]), None);
    }

    #[test]
    fn the_source_tree_has_the_script() {
        assert!(find_script(&own_places()).is_some());
    }

    #[test]
    fn builds_only_the_arguments_that_are_given() {
        let cwd = Path::new("alpha");
        let bare = WrapRequest {
            focus: Some("  ".into()),
            done: vec![" ".into()],
            ..WrapRequest::default()
        };
        assert_eq!(script_args(cwd, &bare), ["--repo", "alpha", "--json"]);

        let full = WrapRequest {
            focus: Some("-- fix \"login\"; rm -rf $HOME".into()),
            done: vec!["A1".into(), " B2 ".into()],
            pr: Some(12),
            pause_title: Some("Pick up later".into()),
            priority: Some("P1".into()),
            next: Some("Run the tests".into()),
            dry_run: true,
            ..WrapRequest::default()
        };
        assert_eq!(
            script_args(cwd, &full),
            [
                "--repo",
                "alpha",
                "--json",
                "--focus=-- fix \"login\"; rm -rf $HOME",
                "--done=A1,B2",
                "--pr=12",
                "--pause-title=Pick up later",
                "--priority=P1",
                "--next=Run the tests",
                "--dry-run",
            ]
        );
    }

    #[test]
    fn appends_one_compact_line_per_wrap() {
        let root = tempdir().unwrap();
        let data = root.path().join("not").join("made yet");
        append_friction(&data, 1_000, "alpha", &friction()).unwrap();
        append_friction(&data, 2_000, "beta", &SessionFriction::default()).unwrap();
        assert_eq!(
            lines_in(&data),
            [
                r#"{"ts":1000,"repo":"alpha","friction":{"model":"model-a","provider":"provider-a","turns":3,"tool_calls":9,"tool_errors":2,"retries":1,"context_pct":42.9}}"#,
                r#"{"ts":2000,"repo":"beta","friction":{"model":null,"provider":null,"turns":0,"tool_calls":0,"tool_errors":0,"retries":0,"context_pct":null}}"#,
            ]
        );
    }

    #[test]
    fn records_names_and_no_paths() {
        assert_eq!(repo_name(&Path::new("work").join("alpha")), "alpha");
        for (given, kept) in [
            ("owner/model-a", "owner/model-a"),
            ("model-a:7b", "model-a:7b"),
            (r"C:\models\model-a.gguf", "model-a.gguf"),
            ("C:/models/model-a.gguf", "model-a.gguf"),
            ("/srv/model-a.gguf", "model-a.gguf"),
            ("~/model-a.gguf", "model-a.gguf"),
            ("srv/models/model-a.gguf", "model-a.gguf"),
        ] {
            assert_eq!(plain_name(given), kept, "{given}");
        }
        assert_eq!(plain_name(&"x".repeat(500)).len(), MAX_NAME_CHARS);
    }

    #[test]
    fn a_wrap_returns_the_scripts_answer_and_records_friction_only_when_it_is_real() {
        if !has_node() {
            return;
        }
        let (_root, repo, app, data) = world(ECHO);
        let starts = [app];
        let focus = "a \"quoted\" & $(odd) %PATH% focus";
        let mut request = WrapRequest {
            focus: Some(focus.into()),
            dry_run: true,
            friction: Some(friction()),
            ..request_in(&repo)
        };
        let preview = wrap(&request, &starts, Ok(data.clone())).unwrap();
        assert_eq!(preview["args"][0], "--repo");
        assert_eq!(preview["args"][1], request.cwd.as_str());
        assert_eq!(preview["args"][3], format!("--focus={focus}"));
        assert_eq!(preview["args"][4], "--dry-run");
        assert!(!data.exists());

        request.dry_run = false;
        let real = wrap(&request, &starts, Ok(data.clone())).unwrap();
        assert_eq!(real["warnings"], json!([]));
        let lines = lines_in(&data);
        assert_eq!(lines.len(), 1);
        let line: Value = serde_json::from_str(&lines[0]).unwrap();
        assert_eq!(line["repo"], "alpha");
        assert_eq!(line["friction"]["tool_errors"], 2);
        assert!(!lines[0].contains("focus"), "{}", lines[0]);

        request.friction = None;
        wrap(&request, &starts, Ok(data.clone())).unwrap();
        assert_eq!(lines_in(&data).len(), 1);
    }

    #[test]
    fn a_record_that_cannot_be_kept_is_a_warning_and_not_a_failed_wrap() {
        if !has_node() {
            return;
        }
        let (_root, repo, app, _) = world(ECHO);
        let request = WrapRequest {
            friction: Some(friction()),
            ..request_in(&repo)
        };
        let result = wrap(&request, &[app], Err("no data folder".into())).unwrap();
        let warning = result["warnings"][0].as_str().unwrap();
        assert!(warning.contains("no data folder"), "{warning}");
    }

    #[test]
    fn a_script_that_fails_or_contradicts_mode_is_an_error_and_records_nothing() {
        if !has_node() {
            return;
        }
        for (script, expected) in [
            (
                "process.stderr.write('wrap: repo is not a git repository\\n'); process.exitCode = 2;",
                "repo is not a git repository",
            ),
            ("process.exitCode = 3;", "The wrap script stopped with"),
            ("process.stdout.write('hello');", "could not be read"),
            (
                "process.stdout.write(JSON.stringify({ dryRun: true, warnings: [] }));",
                "different mode",
            ),
        ] {
            let (_root, repo, app, data) = world(script);
            let request = WrapRequest {
                friction: Some(friction()),
                ..request_in(&repo)
            };
            let err = wrap(&request, &[app], Ok(data.clone())).unwrap_err();
            assert!(err.contains(expected), "{err}");
            assert!(!data.exists());
        }
    }

    #[test]
    fn says_so_when_there_is_no_script() {
        let root = tempdir().unwrap();
        let err = wrap(&request_in(root.path()), &[], Err(String::new())).unwrap_err();
        assert!(err.contains(SCRIPT), "{err}");
    }
}
