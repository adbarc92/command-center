//! Claude Code session hook health inspection (O10).
//!
//! Per O10-q (Decision 0009), Vantage reports failing Claude session hooks without building new
//! hooks or editing `~/.claude/settings.json`.

use std::collections::HashSet;
use std::fs::File;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;

use crate::pty::resolve::{find_program, is_launchable, SearchEnv};

/// Maximum size of `~/.claude/settings.json` read for inspection.
const MAX_SETTINGS_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HookIssue {
    pub event: String,
    pub command: String,
    pub problem: String,
    pub fix_hint: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HooksHealthReport {
    pub settings_path: String,
    pub checked_hooks: usize,
    pub issues: Vec<HookIssue>,
}

/// `$CLAUDE_CONFIG_DIR/settings.json` when Claude Code is pointed elsewhere, else
/// `~/.claude/settings.json`.
pub fn default_claude_settings_path() -> PathBuf {
    if let Some(dir) = std::env::var_os("CLAUDE_CONFIG_DIR").filter(|d| !d.is_empty()) {
        return PathBuf::from(dir).join("settings.json");
    }
    let home_var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let home = std::env::var_os(home_var)
        .map(PathBuf::from)
        .unwrap_or_default();
    home.join(".claude").join("settings.json")
}

/// Inspects a Claude Code `settings.json` file for hooks that will fail to run.
///
/// A missing file returns an empty healthy report. Malformed JSON returns a single parse issue.
pub fn inspect_claude_hooks(settings_path: &Path) -> HooksHealthReport {
    let path_var = std::env::var("PATH").ok();
    let pathext_var = std::env::var("PATHEXT").ok();
    let home_var = std::env::var(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).ok();
    let cwd = std::env::temp_dir();
    let env = SearchEnv {
        windows: cfg!(windows),
        path: path_var.as_deref(),
        pathext: pathext_var.as_deref(),
        home: home_var.as_deref(),
        system_dir: None,
        cwd: &cwd,
        is_file: &is_launchable,
    };
    inspect_claude_hooks_with(settings_path, &env, &|p| p.exists())
}

fn display_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn inspect_claude_hooks_with(
    settings_path: &Path,
    env: &SearchEnv<'_>,
    path_exists: &dyn Fn(&Path) -> bool,
) -> HooksHealthReport {
    let shown_path = display_path(settings_path);
    let mut report = HooksHealthReport {
        settings_path: shown_path,
        checked_hooks: 0,
        issues: Vec::new(),
    };

    let file = match File::open(settings_path) {
        Ok(f) => f,
        Err(e) if e.kind() == ErrorKind::NotFound => return report,
        Err(e) => {
            report.issues.push(HookIssue {
                event: "settings.json".to_owned(),
                command: String::new(),
                problem: format!("Could not read Claude settings file: {e}"),
                fix_hint: "Check read permissions on ~/.claude/settings.json.".to_owned(),
            });
            return report;
        }
    };

    let mut bytes = Vec::new();
    if let Err(e) = file.take(MAX_SETTINGS_BYTES + 1).read_to_end(&mut bytes) {
        report.issues.push(HookIssue {
            event: "settings.json".to_owned(),
            command: String::new(),
            problem: format!("Could not read Claude settings file: {e}"),
            fix_hint: "Verify ~/.claude/settings.json is readable.".to_owned(),
        });
        return report;
    }

    if bytes.len() as u64 > MAX_SETTINGS_BYTES {
        report.issues.push(HookIssue {
            event: "settings.json".to_owned(),
            command: String::new(),
            problem: "Claude settings file exceeds the 2 MB inspection limit.".to_owned(),
            fix_hint: "Inspect ~/.claude/settings.json for unexpected bulk content.".to_owned(),
        });
        return report;
    }

    let root: Value = match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(e) => {
            report.issues.push(HookIssue {
                event: "settings.json".to_owned(),
                command: String::new(),
                problem: format!("Claude settings file is not valid JSON: {e}"),
                fix_hint: "Fix the JSON syntax in ~/.claude/settings.json so Claude Code can load its hooks."
                    .to_owned(),
            });
            return report;
        }
    };

    let Some(hooks_val) = root.get("hooks") else {
        return report;
    };
    if hooks_val.is_null() {
        return report;
    }
    let Some(hooks_map) = hooks_val.as_object() else {
        report.issues.push(HookIssue {
            event: "hooks".to_owned(),
            command: String::new(),
            problem: "The \"hooks\" field in settings.json is not a JSON object.".to_owned(),
            fix_hint: "Replace \"hooks\" with an object mapping hook event names (such as \"Stop\") to matcher arrays."
                .to_owned(),
        });
        return report;
    };

    let mut events: Vec<&String> = hooks_map.keys().collect();
    events.sort();

    for event in events {
        let Some(groups) = hooks_map.get(event).and_then(Value::as_array) else {
            continue;
        };
        for group in groups {
            let Some(entries) = group.get("hooks").and_then(Value::as_array) else {
                continue;
            };
            for entry in entries {
                let Some(obj) = entry.as_object() else {
                    continue;
                };
                if let Some(kind) = obj.get("type").and_then(Value::as_str) {
                    if kind != "command" {
                        continue;
                    }
                }
                report.checked_hooks += 1;
                if let Some(issue) = inspect_hook_entry(event, obj, env, path_exists) {
                    report.issues.push(issue);
                }
            }
        }
    }

    report
}

fn inspect_hook_entry(
    event: &str,
    entry: &serde_json::Map<String, Value>,
    env: &SearchEnv<'_>,
    path_exists: &dyn Fn(&Path) -> bool,
) -> Option<HookIssue> {
    let raw_cmd = entry.get("command").and_then(Value::as_str).unwrap_or("");
    let cmd = raw_cmd.trim();
    if cmd.is_empty() {
        return Some(HookIssue {
            event: event.to_owned(),
            command: String::new(),
            problem: "Hook has a missing or empty command.".to_owned(),
            fix_hint:
                "Set \"command\" to the executable or script to run, or remove this hook entry."
                    .to_owned(),
        });
    }

    let unquoted = strip_outer_quotes(cmd);
    let whole_exists =
        !has_unexpanded_var(unquoted) && path_exists(&expand_home(unquoted, env.home));

    // Explicit `args` array (e.g. `args: []`, the 2026-11-30 failure mode): Claude Code treats
    // `command` as a single executable path/name rather than a shell command line.
    if let Some(args_val) = entry.get("args").and_then(Value::as_array) {
        if cmd.chars().any(char::is_whitespace) && !whole_exists {
            let problem = if args_val.is_empty() {
                "Command contains spaces alongside an empty \"args\" array, so Claude Code looks for an executable with that entire string as its name."
                    .to_owned()
            } else {
                "Command contains spaces alongside \"args\", so Claude Code looks for a single executable matching the entire \"command\" string."
                    .to_owned()
            };
            return Some(HookIssue {
                event: event.to_owned(),
                command: cmd.to_owned(),
                problem,
                fix_hint: "Put only the executable name or path in \"command\" and move its arguments into \"args\", or remove \"args\" so it runs through a shell."
                    .to_owned(),
            });
        }

        if let Some(issue) = check_program(event, cmd, unquoted, env, path_exists) {
            return Some(issue);
        }

        let arg_strings: Vec<String> = args_val
            .iter()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect();
        return check_script_args(event, cmd, &arg_strings, env, path_exists);
    }

    // Shell command-line form (no `args` field).
    if whole_exists {
        return None;
    }

    let tokens = split_command_tokens(cmd);
    let prog_idx = tokens
        .iter()
        .position(|tok| !is_env_assignment(tok))
        .unwrap_or(0);
    let Some(program) = tokens.get(prog_idx) else {
        return Some(HookIssue {
            event: event.to_owned(),
            command: cmd.to_owned(),
            problem: "Hook command could not be parsed into an executable.".to_owned(),
            fix_hint: "Set \"command\" to a valid executable or quoted script path.".to_owned(),
        });
    };

    // Detect an unquoted full path that has spaces or arguments stuffed into `command` where the
    // first token is a broken path prefix (e.g. `C:\Program Files\tool\hook.exe --flag`).
    if cmd.chars().any(char::is_whitespace)
        && !cmd.contains('"')
        && !cmd.contains('\'')
        && looks_like_path(program, env.windows)
        && !has_unexpanded_var(program)
    {
        let expanded = expand_home(program, env.home);
        let expanded_str = expanded.to_string_lossy();
        if !path_exists(&expanded) && find_program(&expanded_str, env).is_none() {
            return Some(HookIssue {
                event: event.to_owned(),
                command: cmd.to_owned(),
                problem: format!(
                    "Executable path \"{program}\" does not exist on disk (an unquoted path with spaces or arguments in \"command\" breaks lookup)."
                ),
                fix_hint: "Verify the file exists; quote paths that contain spaces or separate the executable into \"command\" and its parameters into \"args\"."
                    .to_owned(),
            });
        }
    }

    if let Some(issue) = check_program(event, cmd, program, env, path_exists) {
        return Some(issue);
    }

    check_script_args(event, cmd, &tokens[prog_idx + 1..], env, path_exists)
}

fn check_program(
    event: &str,
    full_command: &str,
    program: &str,
    env: &SearchEnv<'_>,
    path_exists: &dyn Fn(&Path) -> bool,
) -> Option<HookIssue> {
    if program.is_empty() || has_unexpanded_var(program) {
        return None;
    }

    if looks_like_path(program, env.windows) {
        let expanded = expand_home(program, env.home);
        let expanded_str = expanded.to_string_lossy();
        if path_exists(&expanded) || find_program(&expanded_str, env).is_some() {
            return None;
        }
        return Some(HookIssue {
            event: event.to_owned(),
            command: full_command.to_owned(),
            problem: format!("Hook target \"{program}\" does not exist on disk."),
            fix_hint:
                "Update the path in ~/.claude/settings.json or reinstall the missing hook script."
                    .to_owned(),
        });
    }

    if find_program(program, env).is_some() {
        return None;
    }

    Some(HookIssue {
        event: event.to_owned(),
        command: full_command.to_owned(),
        problem: format!("Program \"{program}\" was not found on PATH."),
        fix_hint: format!(
            "Install \"{program}\", add its folder to PATH, or specify its full path in ~/.claude/settings.json."
        ),
    })
}

fn check_script_args(
    event: &str,
    full_command: &str,
    args: &[String],
    env: &SearchEnv<'_>,
    path_exists: &dyn Fn(&Path) -> bool,
) -> Option<HookIssue> {
    let inline_code_flags: HashSet<&str> = [
        "-c",
        "-command",
        "-e",
        "--eval",
        "-encodedcommand",
        "-enc",
        "/c",
        "/k",
    ]
    .into_iter()
    .collect();

    let mut skip_next = false;
    for arg in args {
        if skip_next {
            skip_next = false;
            continue;
        }
        let lower = arg.to_ascii_lowercase();
        if inline_code_flags.contains(lower.as_str()) {
            skip_next = true;
            continue;
        }
        if has_unexpanded_var(arg) || !looks_like_absolute_file_path(arg) {
            continue;
        }
        let expanded = expand_home(arg, env.home);
        if !path_exists(&expanded) {
            return Some(HookIssue {
                event: event.to_owned(),
                command: full_command.to_owned(),
                problem: format!("Referenced hook file \"{arg}\" does not exist on disk."),
                fix_hint: "Check that the script path in ~/.claude/settings.json exists or reinstall the hook."
                    .to_owned(),
            });
        }
    }
    None
}

fn strip_outer_quotes(s: &str) -> &str {
    if s.len() >= 2
        && ((s.starts_with('"') && s.ends_with('"')) || (s.starts_with('\'') && s.ends_with('\'')))
    {
        &s[1..s.len() - 1]
    } else {
        s
    }
}

fn has_unexpanded_var(token: &str) -> bool {
    token.contains("${")
        || token.contains("$(")
        || token.contains('%')
        || token
            .as_bytes()
            .windows(2)
            .any(|w| w[0] == b'$' && (w[1].is_ascii_alphabetic() || w[1] == b'_'))
}

fn has_drive_prefix(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

fn looks_like_path(token: &str, windows: bool) -> bool {
    token.starts_with("~/")
        || token.starts_with("~\\")
        || token.contains('/')
        || token.contains('\\')
        || (windows && has_drive_prefix(token))
        || has_drive_prefix(token)
}

fn looks_like_absolute_file_path(token: &str) -> bool {
    if token.contains("://")
        || token.contains(['*', '?', '<', '>', '|', ';', '&'])
        || token.starts_with('-')
    {
        return false;
    }
    if token.starts_with("~/") || token.starts_with("~\\") {
        return token.len() > 2;
    }
    if has_drive_prefix(token) && token.len() > 3 {
        let third = token.as_bytes()[2];
        return third == b'/' || third == b'\\';
    }
    // Unix absolute path (require a second slash so Windows flags like `/c` or `/d` never match).
    token.starts_with('/') && token.len() > 2 && token[1..].contains('/')
}

fn expand_home(token: &str, home: Option<&str>) -> PathBuf {
    if let Some(rest) = token
        .strip_prefix("~/")
        .or_else(|| token.strip_prefix("~\\"))
    {
        if let Some(h) = home.filter(|h| !h.is_empty()) {
            return Path::new(h).join(rest);
        }
    }
    PathBuf::from(token)
}

fn is_env_assignment(token: &str) -> bool {
    let Some((name, _)) = token.split_once('=') else {
        return false;
    };
    !name.is_empty()
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        && !name.starts_with(|c: char| c.is_ascii_digit())
}

fn split_command_tokens(cmd: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut chars = cmd.chars().peekable();

    while let Some(c) = chars.next() {
        match quote {
            Some(q) => {
                if c == q {
                    quote = None;
                } else if q == '"' && c == '\\' && matches!(chars.peek(), Some('"')) {
                    cur.push(chars.next().unwrap());
                } else {
                    cur.push(c);
                }
            }
            None => {
                if c == '"' || c == '\'' {
                    quote = Some(c);
                } else if c.is_whitespace() {
                    if !cur.is_empty() {
                        tokens.push(std::mem::take(&mut cur));
                    }
                } else {
                    cur.push(c);
                }
            }
        }
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }
    tokens
}

/// `hooks_health_check {} -> HooksHealthReport`
///
/// Inspects `~/.claude/settings.json` for broken session hooks on the blocking pool.
#[tauri::command]
pub async fn hooks_health_check() -> Result<HooksHealthReport, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let path = default_claude_settings_path();
        inspect_claude_hooks(&path)
    })
    .await
    .map_err(|e| format!("hook health check failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_ID: AtomicU64 = AtomicU64::new(0);

    struct TempSettings {
        dir: PathBuf,
    }

    impl TempSettings {
        fn new(label: &str) -> Self {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir()
                .join(format!("vantage-hooks-{label}-{}-{id}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self { dir }
        }

        fn write_settings(&self, json: &str) -> PathBuf {
            let path = self.dir.join("settings.json");
            std::fs::write(&path, json).unwrap();
            path
        }

        fn write_file(&self, name: &str) -> PathBuf {
            let path = self.dir.join(name);
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(&path, "ok").unwrap();
            path
        }
    }

    impl Drop for TempSettings {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn fake_env<'a>(
        windows: bool,
        path: &'a str,
        home: Option<&'a str>,
        cwd: &'a Path,
        is_file: &'a dyn Fn(&Path) -> bool,
    ) -> SearchEnv<'a> {
        SearchEnv {
            windows,
            path: Some(path),
            pathext: if windows {
                Some(".EXE;.CMD;.BAT")
            } else {
                None
            },
            home,
            system_dir: None,
            cwd,
            is_file,
        }
    }

    #[test]
    fn missing_settings_file_returns_empty_healthy_report() {
        let tmp = TempSettings::new("missing");
        let missing = tmp.dir.join("settings.json");
        let report = inspect_claude_hooks(&missing);
        assert_eq!(report.checked_hooks, 0);
        assert!(report.issues.is_empty());
    }

    #[test]
    fn healthy_hooks_pass_without_issues() {
        let tmp = TempSettings::new("healthy");
        let script = tmp.write_file("hooks/timer.ps1");
        let script_str = display_path(&script);
        let direct = tmp.write_file("bin/direct-hook.exe");
        let direct_str = display_path(&direct);

        let settings = tmp.write_settings(&format!(
            r#"{{
              "hooks": {{
                "Stop": [
                  {{
                    "matcher": "",
                    "hooks": [
                      {{ "type": "command", "command": "pwsh.exe -NoProfile -File \"{script_str}\"" }},
                      {{ "type": "command", "command": "node", "args": ["${{CLAUDE_PLUGIN_ROOT}}/src/capture.mjs"] }},
                      {{ "type": "command", "command": "{direct_str}" }},
                      {{ "type": "prompt", "prompt": "verify" }}
                    ]
                  }}
                ]
              }}
            }}"#
        ));

        let bin_dir = tmp.dir.join("fake-bin");
        let pwsh = bin_dir.join("pwsh.exe");
        let node = bin_dir.join("node.exe");
        let bin_str = bin_dir.to_string_lossy().into_owned();
        let is_file = |p: &Path| p == pwsh || p == node || p == direct;
        let env = fake_env(true, &bin_str, None, &tmp.dir, &is_file);
        let report = inspect_claude_hooks_with(&settings, &env, &|p| p.exists());

        assert_eq!(report.checked_hooks, 3);
        assert!(
            report.issues.is_empty(),
            "unexpected issues: {:?}",
            report.issues
        );
    }

    #[test]
    fn flags_2026_11_30_command_with_spaces_and_empty_args_bug() {
        let tmp = TempSettings::new("empty-args-bug");
        let settings = tmp.write_settings(
            r#"{
              "hooks": {
                "Stop": [
                  {
                    "matcher": "",
                    "hooks": [
                      {
                        "type": "command",
                        "command": "pwsh.exe -NoProfile -File C:/Users/dev/.claude/hooks/cache-timer.ps1",
                        "args": []
                      }
                    ]
                  }
                ]
              }
            }"#,
        );

        let none = |_: &Path| false;
        let env = fake_env(true, r"C:\tools\bin", None, &tmp.dir, &none);
        let report = inspect_claude_hooks_with(&settings, &env, &|p| p.exists());

        assert_eq!(report.checked_hooks, 1);
        assert_eq!(report.issues.len(), 1);
        assert_eq!(report.issues[0].event, "Stop");
        assert!(report.issues[0].problem.contains("empty \"args\""));
        assert!(report.issues[0].fix_hint.contains("\"args\""));
    }

    #[test]
    fn flags_missing_command_missing_script_path_and_unknown_program() {
        let tmp = TempSettings::new("issues");
        let missing_script = display_path(&tmp.dir.join("hooks/missing.ps1"));
        let missing_exe = display_path(&tmp.dir.join("bin/missing-hook.sh"));
        let settings = tmp.write_settings(&format!(
            r#"{{
              "hooks": {{
                "SessionStart": [
                  {{
                    "matcher": "",
                    "hooks": [
                      {{ "type": "command", "command": "   " }},
                      {{ "type": "command", "command": "{missing_exe}" }}
                    ]
                  }}
                ],
                "Stop": [
                  {{
                    "matcher": "",
                    "hooks": [
                      {{ "type": "command", "command": "pwsh -NoProfile -File \"{missing_script}\"" }},
                      {{ "type": "command", "command": "no-such-cli-tool --check" }}
                    ]
                  }}
                ]
              }}
            }}"#
        ));

        let bin_dir = tmp.dir.join("fake-bin");
        let pwsh = bin_dir.join("pwsh.exe");
        let bin_str = bin_dir.to_string_lossy().into_owned();
        let is_file = |p: &Path| p == pwsh;
        let env = fake_env(true, &bin_str, None, &tmp.dir, &is_file);
        let report = inspect_claude_hooks_with(&settings, &env, &|p| p.exists());

        assert_eq!(report.checked_hooks, 4);
        assert_eq!(report.issues.len(), 4);
        assert_eq!(report.issues[0].event, "SessionStart");
        assert!(report.issues[0].problem.contains("missing or empty"));
        assert_eq!(report.issues[1].event, "SessionStart");
        assert!(report.issues[1].problem.contains("does not exist"));
        assert_eq!(report.issues[2].event, "Stop");
        assert!(report.issues[2].problem.contains("does not exist"));
        assert_eq!(report.issues[3].event, "Stop");
        assert!(report.issues[3].problem.contains("not found on PATH"));
    }

    #[test]
    fn flags_unquoted_path_with_spaces_and_arguments() {
        let tmp = TempSettings::new("unquoted-spaces");
        let settings = tmp.write_settings(
            r#"{
              "hooks": {
                "Stop": [
                  {
                    "matcher": "",
                    "hooks": [
                      { "type": "command", "command": "C:/Program Files/Missing Hook/run.exe --fast" }
                    ]
                  }
                ]
              }
            }"#,
        );
        let none = |_: &Path| false;
        let env = fake_env(true, r"C:\tools\bin", None, &tmp.dir, &none);
        let report = inspect_claude_hooks_with(&settings, &env, &|p| p.exists());

        assert_eq!(report.checked_hooks, 1);
        assert_eq!(report.issues.len(), 1);
        assert!(report.issues[0].problem.contains("does not exist"));
    }

    #[test]
    fn malformed_json_reports_a_parse_issue() {
        let tmp = TempSettings::new("bad-json");
        let settings = tmp.write_settings("{ \"hooks\": [ broken json");
        let report = inspect_claude_hooks(&settings);
        assert_eq!(report.checked_hooks, 0);
        assert_eq!(report.issues.len(), 1);
        assert_eq!(report.issues[0].event, "settings.json");
        assert!(report.issues[0].problem.contains("not valid JSON"));
    }
}
