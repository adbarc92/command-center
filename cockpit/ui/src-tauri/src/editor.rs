//! Opening a file named in the app (a path in a terminal's output, a link in a conversation) in
//! the operator's editor: `open_in_editor`.
//!
//! The path is untrusted: a model wrote it, or a program printed it. Three rules keep a click on
//! it from doing anything but showing a file:
//!
//!   1. Only an existing regular file is opened. The path is canonicalised first, and folders,
//!      devices and anything on another machine (which Windows would connect to, and hand the
//!      operator's credentials) are refused. That includes a network drive, and a link or
//!      junction to a share: they are found before anything follows them.
//!   2. The file is never handed to the system's default handler, which would run a program, a
//!      script or a shortcut. It is an argument to the editor the operator chose, or else shown
//!      in its folder.
//!   3. No shell. The editor is started directly, with its arguments filled in from a template.
//!      On Windows that means the editor's real executable: Rust refuses some arguments to a
//!      `.cmd` launcher, and a `.cmd` launcher is run by `cmd.exe`.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// What `config.editor` says: which editor opens files. See `EditorSetting` in `types.ts`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct EditorSetting {
    /// `vscode`, `cursor`, `notepadpp`, `notepad`, `folder` or `custom`. Anything else, or none,
    /// is VS Code where it is installed and the folder where it is not.
    pub preset: String,
    /// For `custom`: the program to start.
    pub program: String,
    /// For `custom`: its arguments, in which `{path}`, `{line}` and `{col}` are filled in.
    pub args: Vec<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Preset {
    Auto,
    VsCode,
    Cursor,
    NotepadPlusPlus,
    Notepad,
    Folder,
    Custom,
}

impl Preset {
    pub fn of(name: &str) -> Self {
        match name {
            "vscode" => Self::VsCode,
            "cursor" => Self::Cursor,
            "notepadpp" => Self::NotepadPlusPlus,
            "notepad" => Self::Notepad,
            "folder" => Self::Folder,
            "custom" => Self::Custom,
            _ => Self::Auto,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Auto | Self::VsCode => "VS Code",
            Self::Cursor => "Cursor",
            Self::NotepadPlusPlus => "Notepad++",
            Self::Notepad => "Notepad",
            Self::Folder => "the folder",
            Self::Custom => "your editor",
        }
    }

    /// The editor's arguments, as a template.
    fn args(self) -> Vec<String> {
        let args: &[&str] = match self {
            Self::Auto | Self::VsCode | Self::Cursor => &["--goto", "{path}:{line}:{col}"],
            Self::NotepadPlusPlus => &["-n{line}", "-c{col}", "{path}"],
            _ => &["{path}"],
        };
        args.iter().map(|a| a.to_string()).collect()
    }
}

/// How a file is to be opened.
#[derive(Debug, PartialEq)]
pub enum Plan {
    Editor {
        program: PathBuf,
        args: Vec<String>,
        name: String,
    },
    /// Shown in its folder, and why, when that is not what the operator chose.
    Folder { note: Option<String> },
}

/// What `open_in_editor` did.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    /// `editor` or `folder`.
    pub with: &'static str,
    /// Something to tell the operator: it was not opened the way they chose, and why.
    pub note: Option<String>,
}

/// The editor to open a file with. `find` says where a preset's program is, if it is anywhere.
pub fn plan(setting: &EditorSetting, find: impl Fn(Preset) -> Option<PathBuf>) -> Plan {
    let preset = Preset::of(&setting.preset);
    match preset {
        Preset::Folder => Plan::Folder { note: None },
        Preset::Custom => {
            let program = setting.program.trim();
            if program.is_empty() {
                return Plan::Folder {
                    note: Some(
                        "No program is set for opening files, so the file is shown in its folder instead."
                            .into(),
                    ),
                };
            }
            let program = PathBuf::from(program);
            Plan::Editor {
                name: program
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| preset.label().into()),
                program,
                args: setting.args.clone(),
            }
        }
        _ => {
            let wanted = if preset == Preset::Auto {
                Preset::VsCode
            } else {
                preset
            };
            match find(wanted) {
                Some(program) => Plan::Editor {
                    program,
                    args: wanted.args(),
                    name: wanted.label().into(),
                },
                // Nobody chose VS Code by not choosing: no need to say it is missing.
                None if preset == Preset::Auto => Plan::Folder { note: None },
                None => Plan::Folder {
                    note: Some(format!(
                        "{} wasn't found on this computer, so the file is shown in its folder instead.",
                        preset.label()
                    )),
                },
            }
        }
    }
}

/// The arguments with `{path}`, `{line}` and `{col}` filled in; without a place, the first line
/// and column. A template that never says `{path}` gets the file at the end.
pub fn expand(
    template: &[String],
    file: &Path,
    line: Option<u32>,
    col: Option<u32>,
) -> Vec<String> {
    let path = file.to_string_lossy();
    let line = line.filter(|&n| n > 0).unwrap_or(1).to_string();
    let col = col.filter(|&n| n > 0).unwrap_or(1).to_string();
    let mut args: Vec<String> = template
        .iter()
        .map(|arg| {
            arg.replace("{line}", &line)
                .replace("{col}", &col)
                .replace("{path}", &path)
        })
        .collect();
    if !template.iter().any(|arg| arg.contains("{path}")) {
        args.push(path.into_owned());
    }
    args
}

/// A path on another machine, or a device: `\\server\share`, `//server/share`, `\\.\COM1`, and
/// the same with the slashes mixed (`/\server\share`), which Windows reads the same way.
fn is_remote(path: &str) -> bool {
    let mut chars = path.chars();
    let slash = |c: Option<char>| matches!(c, Some('\\' | '/'));
    (slash(chars.next()) && slash(chars.next())) || matches!(root_of(Path::new(path)), Root::Remote)
}

/// Where a path starts.
enum Root {
    /// A drive letter, upper case.
    Drive(char),
    /// Somewhere on this machine without a drive letter.
    Local,
    /// A share on another machine, or a device.
    Remote,
}

fn root_of(path: &Path) -> Root {
    use std::path::{Component, Prefix};
    match path.components().next() {
        Some(Component::Prefix(p)) => match p.kind() {
            Prefix::Disk(d) | Prefix::VerbatimDisk(d) => {
                Root::Drive(d.to_ascii_uppercase() as char)
            }
            // A volume mounted in a folder, which a junction can lead to.
            Prefix::Verbatim(name) if name.to_string_lossy().starts_with("Volume{") => Root::Local,
            _ => Root::Remote,
        },
        _ => Root::Local,
    }
}

/// `a\.\b\..\c` as `a\c`, as Windows reads it: without looking at the disk.
fn lexical(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

fn another_computer(raw: &str) -> String {
    format!("{raw} is on another computer. Only files on this one are opened from here.")
}

/// How many links one path may go through.
const MAX_LINKS: usize = 32;

/// Walks `path` one folder at a time, following each link and junction by reading it, never by
/// going through it, and refuses the path when one of them leads to another computer or a network
/// drive. `canonicalize` would follow them itself, and connect. `link_of` says where a link leads
/// (None for anything that is not a link); `network_drive` whether a drive letter is a mapped share.
fn follow_links(
    path: &Path,
    raw: &str,
    link_of: &dyn Fn(&Path) -> std::io::Result<Option<PathBuf>>,
    network_drive: &dyn Fn(char) -> bool,
) -> Result<(), String> {
    use std::path::Component;
    let mut path = lexical(path);
    for _ in 0..=MAX_LINKS {
        match root_of(&path) {
            Root::Remote => return Err(another_computer(raw)),
            Root::Drive(d) if network_drive(d) => {
                return Err(format!(
                    "{raw} is on {d}:, a network drive, so it is really on another computer. \
                     Only files on this one are opened from here."
                ))
            }
            _ => {}
        }
        let parts: Vec<Component> = path.components().collect();
        let mut walked = PathBuf::new();
        let mut next = None;
        for (i, part) in parts.iter().enumerate() {
            walked.push(part);
            if !matches!(part, Component::Normal(_)) {
                continue;
            }
            let Some(target) = link_of(&walked).map_err(|_| format!("Could not find {raw}."))?
            else {
                continue;
            };
            // A target that names its own drive or share replaces the folder it is in.
            let mut joined = walked.parent().unwrap_or(Path::new("")).join(target);
            for rest in &parts[i + 1..] {
                joined.push(rest);
            }
            next = Some(lexical(&joined));
            break;
        }
        match next {
            Some(n) => path = n,
            None => return Ok(()),
        }
    }
    Err(format!(
        "{raw} goes through too many links, so it was not opened."
    ))
}

/// Where the link or junction at `path` leads, read from the link itself. None for anything else.
fn link_at(path: &Path) -> std::io::Result<Option<PathBuf>> {
    match std::fs::symlink_metadata(path) {
        // On Windows, a junction is a link here too.
        Ok(meta) if meta.file_type().is_symlink() => std::fs::read_link(path).map(Some),
        _ => Ok(None),
    }
}

/// Whether a drive letter is a share on another computer, mapped to a letter.
#[cfg(windows)]
fn is_network_drive(drive: char) -> bool {
    use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
    const DRIVE_REMOTE: u32 = 4;
    let root: Vec<u16> = format!("{drive}:\\").encode_utf16().chain([0]).collect();
    // SAFETY: `root` is a NUL-terminated wide string that outlives the call.
    unsafe { GetDriveTypeW(root.as_ptr()) == DRIVE_REMOTE }
}

#[cfg(not(windows))]
fn is_network_drive(_: char) -> bool {
    false
}

/// `\\?\C:\x` as `C:\x`. What `canonicalize` returns on Windows, which editors do not all take.
fn simplify(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    match text.strip_prefix(r"\\?\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => PathBuf::from(rest),
        _ => path,
    }
}

/// The file a path names: absolute, or relative to `cwd`. Only an existing regular file on this
/// machine. The error is a sentence for the operator.
pub fn resolve(raw: &str, cwd: Option<&str>) -> Result<PathBuf, String> {
    if raw.chars().any(char::is_control) {
        return Err("That path has control characters in it, so it was not opened.".into());
    }
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("There is no path to open.".into());
    }
    if is_remote(raw) {
        return Err(another_computer(raw));
    }
    let mut path = PathBuf::from(raw);
    // Git Bash writes C:\x as /c/x.
    if cfg!(windows) {
        let b = raw.as_bytes();
        if b.len() >= 2
            && b[0] == b'/'
            && b[1].is_ascii_alphabetic()
            && (b.len() == 2 || b[2] == b'/')
        {
            path = PathBuf::from(format!(
                "{}:/{}",
                (b[1] as char).to_ascii_uppercase(),
                raw.get(3..).unwrap_or("")
            ));
        }
    }
    if !path.is_absolute() {
        let base = cwd.map(str::trim).filter(|c| !c.is_empty());
        let Some(base) = base.filter(|b| Path::new(b).is_absolute() && !is_remote(b)) else {
            return Err(format!(
                "{raw} is relative, and there is no folder to find it in."
            ));
        };
        path = Path::new(base).join(path);
    }
    // A second colon on Windows names a stream inside a file, not the file.
    if cfg!(windows)
        && path
            .to_string_lossy()
            .get(2..)
            .is_some_and(|rest| rest.contains(':'))
    {
        return Err(format!("Could not find {raw}."));
    }
    // Before anything reads the disk: a mapped drive, or a link to a share, would connect.
    if cfg!(windows) {
        follow_links(&path, raw, &link_at, &is_network_drive)?;
    }
    let canonical = std::fs::canonicalize(&path)
        .map(simplify)
        .map_err(|_| format!("Could not find {raw}."))?;
    if is_remote(&canonical.to_string_lossy()) {
        return Err(another_computer(raw));
    }
    let meta = std::fs::metadata(&canonical).map_err(|_| format!("Could not find {raw}."))?;
    if meta.is_dir() {
        return Err(format!("{raw} is a folder, not a file."));
    }
    if !meta.is_file() {
        return Err(format!("{raw} is not a file that can be opened."));
    }
    Ok(canonical)
}

// ── where the editors are ─────────────────────────────────────────────────────

/// Where to look for a preset's program: its usual folders, then names on `PATH`.
struct Places {
    /// The program's own file name.
    exe: &'static str,
    dirs: Vec<PathBuf>,
    /// Names to look for on `PATH`. A launcher script found there (`code.cmd`) is not run: the
    /// program is looked for in the folders above it.
    on_path: &'static [&'static str],
}

fn places(preset: Preset, env: &dyn Fn(&str) -> Option<OsString>) -> Option<Places> {
    let under = |var: &str, rest: &str| env(var).map(|v| PathBuf::from(v).join(rest));
    let dirs = |list: Vec<Option<PathBuf>>| list.into_iter().flatten().collect::<Vec<_>>();
    if cfg!(windows) {
        Some(match preset {
            Preset::Auto | Preset::VsCode => Places {
                exe: "Code.exe",
                dirs: dirs(vec![
                    under("LOCALAPPDATA", r"Programs\Microsoft VS Code"),
                    under("ProgramFiles", "Microsoft VS Code"),
                    under("ProgramFiles(x86)", "Microsoft VS Code"),
                ]),
                on_path: &["code.cmd", "code"],
            },
            Preset::Cursor => Places {
                exe: "Cursor.exe",
                dirs: dirs(vec![
                    under("LOCALAPPDATA", r"Programs\cursor"),
                    under("ProgramFiles", "Cursor"),
                ]),
                on_path: &["cursor.cmd", "cursor"],
            },
            Preset::NotepadPlusPlus => Places {
                exe: "notepad++.exe",
                dirs: dirs(vec![
                    under("ProgramFiles", "Notepad++"),
                    under("ProgramFiles(x86)", "Notepad++"),
                ]),
                on_path: &["notepad++.exe"],
            },
            Preset::Notepad => Places {
                exe: "notepad.exe",
                dirs: dirs(vec![
                    under("SystemRoot", "System32"),
                    env("SystemRoot").map(PathBuf::from),
                ]),
                on_path: &[],
            },
            _ => return None,
        })
    } else if cfg!(target_os = "macos") {
        Some(match preset {
            Preset::Auto | Preset::VsCode => Places {
                exe: "code",
                dirs: dirs(vec![
                    Some(PathBuf::from(
                        "/Applications/Visual Studio Code.app/Contents/Resources/app/bin",
                    )),
                    under(
                        "HOME",
                        "Applications/Visual Studio Code.app/Contents/Resources/app/bin",
                    ),
                ]),
                on_path: &["code"],
            },
            Preset::Cursor => Places {
                exe: "cursor",
                dirs: dirs(vec![Some(PathBuf::from(
                    "/Applications/Cursor.app/Contents/Resources/app/bin",
                ))]),
                on_path: &["cursor"],
            },
            _ => return None,
        })
    } else {
        Some(match preset {
            Preset::Auto | Preset::VsCode => Places {
                exe: "code",
                dirs: Vec::new(),
                on_path: &["code"],
            },
            Preset::Cursor => Places {
                exe: "cursor",
                dirs: Vec::new(),
                on_path: &["cursor"],
            },
            _ => return None,
        })
    }
}

fn same_name(a: &std::ffi::OsStr, b: &str) -> bool {
    let a = a.to_string_lossy();
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

/// The preset's program, if it is installed.
fn find_with(preset: Preset, env: &dyn Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
    let places = places(preset, env)?;
    for dir in &places.dirs {
        let candidate = dir.join(places.exe);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    let path = env("PATH")?;
    for name in places.on_path {
        for dir in std::env::split_paths(&path) {
            let hit = dir.join(name);
            if !hit.is_file() {
                continue;
            }
            if hit.file_name().is_some_and(|n| same_name(n, places.exe)) {
                return Some(hit);
            }
            // VS Code's launcher is in `bin`, Cursor's three folders further down.
            if let Some(found) = hit
                .ancestors()
                .skip(1)
                .take(5)
                .map(|d| d.join(places.exe))
                .find(|c| c.is_file())
            {
                return Some(found);
            }
        }
    }
    None
}

pub fn find(preset: Preset) -> Option<PathBuf> {
    find_with(preset, &|name| std::env::var_os(name))
}

// ── starting things ───────────────────────────────────────────────────────────

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Starts a program and lets it run on. It is waited for on a thread of its own, so nothing is
/// left behind when it ends.
fn start(mut command: Command) -> std::io::Result<()> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command.spawn()?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

fn start_editor(program: &Path, args: &[String], file: &Path) -> std::io::Result<()> {
    let mut command = Command::new(program);
    command.args(args);
    // VS Code and Cursor are Electron: with this set, the program would run as Node instead.
    command.env_remove("ELECTRON_RUN_AS_NODE");
    if let Some(dir) = file.parent() {
        command.current_dir(dir);
    }
    start(command)
}

/// Opens the file's folder with the file selected, where the system can do that.
fn show_in_folder(file: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let root = std::env::var_os("SystemRoot").unwrap_or_else(|| OsString::from(r"C:\Windows"));
        let mut command = Command::new(PathBuf::from(root).join("explorer.exe"));
        // Explorer reads its own command line: the path in quotes right after the comma. A path
        // on Windows cannot contain a quote.
        command.raw_arg(format!("/select,\"{}\"", file.display()));
        start(command)
    }
    #[cfg(target_os = "macos")]
    {
        let mut command = Command::new("/usr/bin/open");
        command.arg("-R").arg(file);
        start(command)
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        // The folder, never the file: xdg-open would run a file it takes for a program.
        let mut command = Command::new("xdg-open");
        command.arg(file.parent().unwrap_or(Path::new("/")));
        start(command)
    }
}

/// `open_in_editor { path, line?, col?, cwd? } -> Opened`. `cwd` is the session's folder, for a
/// relative path. Rejects with a sentence the UI shows.
#[tauri::command]
pub async fn open_in_editor(
    app: tauri::AppHandle,
    store: tauri::State<'_, crate::config::ConfigStore>,
    path: String,
    line: Option<u32>,
    col: Option<u32>,
    cwd: Option<String>,
) -> Result<Opened, String> {
    let file = resolve(&path, cwd.as_deref())?;
    // A config that cannot be read opens files as if nothing were chosen.
    let setting = crate::config::load(&app, &store)
        .ok()
        .and_then(|c| c.editor)
        .unwrap_or_default();
    open_file(
        &file,
        line,
        col,
        &setting,
        find,
        start_editor,
        show_in_folder,
    )
}

/// Opens a resolved file as `setting` says, through `start_editor` and `show_in_folder`. The
/// system's own error text is left out of what the operator reads: it says nothing they can act on.
fn open_file(
    file: &Path,
    line: Option<u32>,
    col: Option<u32>,
    setting: &EditorSetting,
    find: impl Fn(Preset) -> Option<PathBuf>,
    start_editor: impl Fn(&Path, &[String], &Path) -> std::io::Result<()>,
    show_in_folder: impl Fn(&Path) -> std::io::Result<()>,
) -> Result<Opened, String> {
    let folder_failed = |_| format!("Could not show {} in its folder.", file.display());
    match plan(setting, find) {
        Plan::Editor {
            program,
            args,
            name,
        } => match start_editor(&program, &expand(&args, file, line, col), file) {
            Ok(()) => Ok(Opened {
                with: "editor",
                note: None,
            }),
            Err(_) => {
                show_in_folder(file).map_err(folder_failed)?;
                Ok(Opened {
                    with: "folder",
                    note: Some(format!(
                        "{name} didn't start, so the file is shown in its folder instead."
                    )),
                })
            }
        },
        Plan::Folder { note } => {
            show_in_folder(file).map_err(folder_failed)?;
            Ok(Opened {
                with: "folder",
                note,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU32, Ordering};

    fn tmp() -> PathBuf {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let d = std::env::temp_dir().join(format!("cc-editor-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        simplify(fs::canonicalize(&d).unwrap())
    }

    fn strings(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    fn setting(preset: &str) -> EditorSetting {
        EditorSetting {
            preset: preset.into(),
            ..Default::default()
        }
    }

    #[test]
    fn a_template_is_filled_in_without_a_shell() {
        let file = Path::new("/work/my app/a b.ts");
        assert_eq!(
            expand(&Preset::VsCode.args(), file, Some(12), Some(5)),
            strings(&["--goto", "/work/my app/a b.ts:12:5"])
        );
        assert_eq!(
            expand(&Preset::NotepadPlusPlus.args(), file, Some(3), None),
            strings(&["-n3", "-c1", "/work/my app/a b.ts"])
        );
        // Without a place, the top of the file.
        assert_eq!(
            expand(&Preset::VsCode.args(), file, None, None),
            strings(&["--goto", "/work/my app/a b.ts:1:1"])
        );
        assert_eq!(
            expand(&Preset::VsCode.args(), file, Some(0), Some(0))[1],
            "/work/my app/a b.ts:1:1"
        );
        // One that never names the file gets it at the end; braces it does not know stay.
        assert_eq!(
            expand(&strings(&["-w", "{other}"]), file, None, None),
            strings(&["-w", "{other}", "/work/my app/a b.ts"])
        );
        // What is filled in is not read again for placeholders.
        assert_eq!(
            expand(
                &strings(&["{path}"]),
                Path::new("/x/{line}.ts"),
                Some(9),
                None
            ),
            strings(&["/x/{line}.ts"])
        );
    }

    #[test]
    fn the_chosen_editor_is_used_where_it_is_found() {
        let code = PathBuf::from("/apps/Code.exe");
        let found = |p: Preset| (p == Preset::VsCode).then(|| code.clone());
        for preset in ["", "vscode", "something-newer"] {
            assert_eq!(
                plan(&setting(preset), found),
                Plan::Editor {
                    program: code.clone(),
                    args: Preset::VsCode.args(),
                    name: "VS Code".into()
                },
                "{preset:?}"
            );
        }
        assert_eq!(plan(&setting("folder"), found), Plan::Folder { note: None });
    }

    #[test]
    fn a_missing_editor_falls_back_to_the_folder_and_says_so() {
        let none = |_: Preset| None;
        // Nothing was chosen: the folder, quietly.
        assert_eq!(plan(&setting(""), none), Plan::Folder { note: None });
        for (preset, name) in [
            ("vscode", "VS Code"),
            ("cursor", "Cursor"),
            ("notepadpp", "Notepad++"),
            ("notepad", "Notepad"),
        ] {
            let Plan::Folder { note: Some(note) } = plan(&setting(preset), none) else {
                panic!("{preset} should fall back to the folder");
            };
            assert!(note.starts_with(&format!("{name} wasn't found")), "{note}");
        }
    }

    #[test]
    fn a_program_of_the_operators_own_is_started_as_written() {
        let own = EditorSetting {
            preset: "custom".into(),
            program: "C:/Tools/zed.exe".into(),
            args: strings(&["{path}:{line}"]),
            ..Default::default()
        };
        assert_eq!(
            plan(&own, |_| None),
            Plan::Editor {
                program: "C:/Tools/zed.exe".into(),
                args: strings(&["{path}:{line}"]),
                name: "zed.exe".into()
            }
        );
        let Plan::Folder { note: Some(_) } = plan(&setting("custom"), |_| None) else {
            panic!("no program set: the folder, with a note");
        };
    }

    #[test]
    fn only_an_existing_regular_file_is_resolved() {
        let dir = tmp();
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src").join("a.ts"), "x").unwrap();
        fs::write(dir.join("run.bat"), "calc").unwrap();
        let cwd = dir.to_string_lossy().into_owned();
        let a = dir.join("src").join("a.ts");

        assert_eq!(resolve("src/a.ts", Some(&cwd)).unwrap(), a);
        assert_eq!(resolve("./src/../src/a.ts", Some(&cwd)).unwrap(), a);
        assert_eq!(resolve(&a.to_string_lossy(), None).unwrap(), a);
        assert_eq!(
            resolve(&format!("  {}  ", a.display()), Some("/elsewhere")).unwrap(),
            a
        );
        // A script is a file like any other: resolved, to be handed to an editor, never run.
        assert_eq!(resolve("run.bat", Some(&cwd)).unwrap(), dir.join("run.bat"));

        let folder = resolve("src", Some(&cwd)).unwrap_err();
        assert!(folder.contains("is a folder"), "{folder}");
        assert!(resolve(&cwd, None).unwrap_err().contains("is a folder"));
        assert!(resolve("src/missing.ts", Some(&cwd))
            .unwrap_err()
            .starts_with("Could not find"));
        assert!(resolve("src/a.ts", None).unwrap_err().contains("no folder"));
        assert!(resolve("src/a.ts", Some("relative/dir"))
            .unwrap_err()
            .contains("no folder"));
        assert!(resolve("", Some(&cwd)).is_err());
        assert!(resolve("src/a.ts\n", Some(&cwd))
            .unwrap_err()
            .contains("control"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn nothing_on_another_machine_is_touched() {
        for raw in [
            r"\\attacker\share\a.ts",
            "//attacker/share/a.ts",
            r"\\.\COM1",
            r"\\?\UNC\attacker\share\a.ts",
            // Windows reads these as \\attacker\share too.
            r"/\attacker\share\a.ts",
            r"\/attacker/share/a.ts",
            r"/\?\UNC\attacker\share\a.ts",
        ] {
            let why = resolve(raw, Some("/work")).unwrap_err();
            assert!(why.contains("another computer"), "{raw}: {why}");
        }
        for cwd in [
            r"\\attacker\share",
            r"/\attacker\share",
            r"\/attacker/share",
        ] {
            assert!(
                resolve("a.ts", Some(cwd))
                    .unwrap_err()
                    .contains("no folder"),
                "{cwd}"
            );
        }
    }

    /// A made-up disk: `links` are the links in it, and `Z:` is a network drive.
    #[cfg(windows)]
    fn walk(path: &str, links: &[(&str, &str)]) -> Result<(), String> {
        let links: Vec<(PathBuf, PathBuf)> = links
            .iter()
            .map(|(at, to)| (PathBuf::from(at), PathBuf::from(to)))
            .collect();
        follow_links(
            Path::new(path),
            path,
            &|p: &Path| {
                Ok(links
                    .iter()
                    .find(|(at, _)| at == p)
                    .map(|(_, to)| to.clone()))
            },
            &|drive: char| drive == 'Z',
        )
    }

    #[cfg(windows)]
    #[test]
    fn a_link_to_another_machine_is_not_followed() {
        // Links that stay on this machine are fine, wherever they are in the path.
        assert_eq!(walk(r"C:\repo\src\a.ts", &[]), Ok(()));
        assert_eq!(
            walk(r"C:\repo\lib\a.ts", &[(r"C:\repo\lib", r"..\shared\lib")]),
            Ok(())
        );
        assert_eq!(
            walk(r"C:\repo\lib\a.ts", &[(r"C:\repo\lib", r"\\?\D:\shared")]),
            Ok(())
        );
        // A link, or a link to a link, to a share.
        for to in [
            r"\\attacker\share",
            r"\\?\UNC\attacker\share",
            r"/\attacker\share",
        ] {
            let why = walk(r"C:\repo\lib\a.ts", &[(r"C:\repo\lib", to)]).unwrap_err();
            assert!(why.contains("another computer"), "{to}: {why}");
        }
        let why = walk(
            r"C:\repo\a\b.ts",
            &[(r"C:\repo\a", r"C:\x"), (r"C:\x", r"\\attacker\s")],
        )
        .unwrap_err();
        assert!(why.contains("another computer"), "{why}");
        // The file itself a link.
        let why = walk(r"C:\repo\a.ts", &[(r"C:\repo\a.ts", r"\\attacker\s\a.ts")]).unwrap_err();
        assert!(why.contains("another computer"), "{why}");
        // A link that goes round in a circle.
        let why = walk(r"C:\repo\a\b.ts", &[(r"C:\repo\a", r"C:\repo\a")]).unwrap_err();
        assert!(why.contains("too many links"), "{why}");
    }

    #[cfg(windows)]
    #[test]
    fn a_network_drive_is_refused_and_said_to_be_one() {
        for (path, links) in [
            (r"Z:\repo\a.ts", vec![]),
            (r"z:/repo/a.ts", vec![]),
            (r"C:\repo\lib\a.ts", vec![(r"C:\repo\lib", r"Z:\lib")]),
        ] {
            let why = walk(path, &links).unwrap_err();
            assert!(why.contains("network drive"), "{path}: {why}");
            assert!(why.contains("Z:"), "{path}: {why}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_junction_is_seen_as_a_link_and_followed_to_its_file() {
        let dir = tmp();
        fs::create_dir_all(dir.join("real")).unwrap();
        fs::write(dir.join("real").join("a.ts"), "x").unwrap();
        let made = Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(dir.join("link"))
            .arg(dir.join("real"))
            .stdout(Stdio::null())
            .status()
            .unwrap();
        assert!(made.success());
        let target = link_at(&dir.join("link")).unwrap().expect("a link");
        assert_eq!(simplify(target), dir.join("real"));
        assert_eq!(link_at(&dir.join("real")).unwrap(), None);
        assert_eq!(
            resolve(&dir.join("link").join("a.ts").to_string_lossy(), None).unwrap(),
            dir.join("real").join("a.ts")
        );
        let _ = fs::remove_dir(dir.join("link"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn windows_paths_in_their_other_spellings() {
        let dir = tmp();
        fs::write(dir.join("a.ts"), "x").unwrap();
        let text = dir.to_string_lossy().into_owned();
        // Forward slashes, and Git Bash's /c/... form.
        assert_eq!(
            resolve(&format!("{}/a.ts", text.replace('\\', "/")), None).unwrap(),
            dir.join("a.ts")
        );
        let bash = format!(
            "/{}/{}/a.ts",
            text[..1].to_lowercase(),
            text[3..].replace('\\', "/")
        );
        assert_eq!(resolve(&bash, None).unwrap(), dir.join("a.ts"));
        // Never the \\?\ form, which not every editor takes.
        assert!(!resolve(&format!("{text}\\a.ts"), None)
            .unwrap()
            .to_string_lossy()
            .starts_with(r"\\?\"));
        // A stream inside the file is not the file.
        assert!(resolve(&format!("{text}\\a.ts:hidden"), None).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_editor_is_found_by_its_program_never_by_a_launcher_script() {
        let dir = tmp();
        let (exe, launcher_dir, launcher) = if cfg!(windows) {
            (
                "Code.exe",
                dir.join("Microsoft VS Code").join("bin"),
                "code.cmd",
            )
        } else {
            ("code", dir.join("vscode").join("bin"), "code")
        };
        fs::create_dir_all(&launcher_dir).unwrap();
        fs::write(launcher_dir.join(launcher), "@echo off").unwrap();
        let path = OsString::from(launcher_dir.as_os_str());
        let env = |name: &str| (name == "PATH").then(|| path.clone());
        if cfg!(windows) {
            // Only the launcher: nothing is found, and it is not run.
            assert_eq!(find_with(Preset::VsCode, &env), None);
            fs::write(dir.join("Microsoft VS Code").join(exe), "").unwrap();
            assert_eq!(
                find_with(Preset::VsCode, &env),
                Some(dir.join("Microsoft VS Code").join(exe))
            );
        } else {
            assert_eq!(
                find_with(Preset::VsCode, &env),
                Some(launcher_dir.join(exe))
            );
        }
        // Not installed at all.
        let nothing = |_: &str| None;
        assert_eq!(find_with(Preset::VsCode, &nothing), None);
        assert_eq!(find_with(Preset::Folder, &env), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn an_editor_in_its_usual_folder_is_found_first() {
        let dir = tmp();
        let home = dir.join("Programs").join("Microsoft VS Code");
        fs::create_dir_all(&home).unwrap();
        fs::write(home.join("Code.exe"), "").unwrap();
        let local = OsString::from(dir.as_os_str());
        let env = |name: &str| (name == "LOCALAPPDATA").then(|| local.clone());
        assert_eq!(find_with(Preset::VsCode, &env), Some(home.join("Code.exe")));
        let _ = fs::remove_dir_all(&dir);
    }

    /// `open_file` with editors that start, or not, and a folder that shows. What was started is
    /// written to `log`.
    fn open_with(
        setting: &EditorSetting,
        editor_starts: bool,
        log: &std::cell::RefCell<Vec<String>>,
    ) -> Result<Opened, String> {
        let file = Path::new("/work/a.ts");
        open_file(
            file,
            Some(4),
            None,
            setting,
            |p| (p == Preset::VsCode).then(|| PathBuf::from("/apps/code")),
            |program: &Path, args: &[String], _: &Path| {
                log.borrow_mut()
                    .push(format!("{} {}", program.display(), args.join(" ")));
                if editor_starts {
                    Ok(())
                } else {
                    Err(std::io::Error::new(
                        std::io::ErrorKind::NotFound,
                        "The system cannot find the file specified. (os error 2)",
                    ))
                }
            },
            |shown: &Path| {
                log.borrow_mut().push(format!("folder {}", shown.display()));
                Ok(())
            },
        )
    }

    #[test]
    fn a_file_is_opened_in_the_planned_editor_or_else_its_folder() {
        let log = std::cell::RefCell::new(Vec::new());
        let opened = open_with(&setting("vscode"), true, &log).unwrap();
        assert_eq!(
            opened,
            Opened {
                with: "editor",
                note: None
            }
        );
        assert_eq!(*log.borrow(), ["/apps/code --goto /work/a.ts:4:1"]);

        // The editor would not start: the folder, and a plain sentence, not the system's words.
        log.borrow_mut().clear();
        let opened = open_with(&setting("vscode"), false, &log).unwrap();
        assert_eq!(opened.with, "folder");
        let note = opened.note.unwrap();
        assert_eq!(
            note,
            "VS Code didn't start, so the file is shown in its folder instead."
        );
        assert_eq!(log.borrow().last().unwrap(), "folder /work/a.ts");

        // The folder, chosen: nothing else is started.
        log.borrow_mut().clear();
        let opened = open_with(&setting("folder"), true, &log).unwrap();
        assert_eq!(
            opened,
            Opened {
                with: "folder",
                note: None
            }
        );
        assert_eq!(*log.borrow(), ["folder /work/a.ts"]);
    }

    #[test]
    fn the_setting_reads_from_and_writes_to_the_contract() {
        let json = serde_json::json!({ "preset": "custom", "program": "zed", "args": ["{path}"], "later": 1 });
        let setting: EditorSetting = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(setting.preset, "custom");
        assert_eq!(serde_json::to_value(&setting).unwrap(), json);
        let empty: EditorSetting = serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(Preset::of(&empty.preset), Preset::Auto);
    }
}
