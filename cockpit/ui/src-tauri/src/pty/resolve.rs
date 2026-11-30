//! Turning a launch profile's `program` into something a pty can actually start.
//!
//! Two things make this more than `Command::new(program)`:
//!
//! - **Finding it.** `claude` is usually a shim on `PATH`, and on Windows the name alone says
//!   nothing: the directory search has to try each `PATHEXT` extension, and the extensionless
//!   shell script npm drops next to `claude.cmd` must not be picked.
//! - **Starting it.** ConPTY hands the command line to `CreateProcessW`, which can only start
//!   real executables. A `.cmd`/`.bat` shim has to go through `cmd.exe`, a `.ps1` through
//!   PowerShell.
//!
//! Everything here is a pure function of an injected [`SearchEnv`], so both platforms' rules
//! are tested on whichever platform runs the tests.

use std::path::{Path, PathBuf};

/// The environment variable that carries a batch file's command line to `cmd.exe`.
/// See [`plan_launch`] for why it exists.
pub const BAT_COMMAND_LINE_VAR: &str = "CC_PTY_CMDLINE";

/// `cmd.exe` refuses command lines longer than 8191 characters.
const BAT_COMMAND_LINE_MAX: usize = 8000;

/// What the search needs to know about the machine.
pub struct SearchEnv<'a> {
    /// Apply Windows rules (`;` separators, `PATHEXT`, interpreter shims) or Unix ones.
    pub windows: bool,
    /// `PATH` as the child will see it.
    pub path: Option<&'a str>,
    /// `PATHEXT`; Windows only.
    pub pathext: Option<&'a str>,
    /// The user's home directory, for the well-known install directories on Unix.
    pub home: Option<&'a str>,
    /// The directory a relative `program` path is relative to.
    pub cwd: &'a Path,
    /// Whether a path is a file that can be started.
    pub is_file: &'a dyn Fn(&Path) -> bool,
}

/// A resolved command: the executable to start, its arguments, and environment to add.
#[derive(Debug, PartialEq, Eq)]
pub struct Launch {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
}

const DEFAULT_PATHEXT: &str = ".COM;.EXE;.BAT;.CMD";

/// Where agent CLIs install themselves on Unix. A desktop app started from the Finder or a
/// launcher inherits a minimal `PATH` that has none of these, so they are searched as a
/// fallback after `PATH` itself.
const UNIX_HOME_BIN_DIRS: &[&str] = &[".local/bin", ".claude/local", ".bun/bin", ".npm-global/bin"];
const UNIX_SYSTEM_BIN_DIRS: &[&str] = &["/opt/homebrew/bin", "/usr/local/bin"];

/// Find `name` the way a shell would: as a path if it looks like one, else on `PATH`.
///
/// The current directory is deliberately **not** searched for a bare name (as `cmd.exe` would):
/// a repository must not be able to shadow `claude` by containing a file of that name.
pub fn find_program(name: &str, env: &SearchEnv) -> Option<PathBuf> {
    if name.is_empty() {
        return None;
    }
    if is_path_like(name, env.windows) {
        let candidate = if is_absolute(name, env.windows) {
            PathBuf::from(name)
        } else {
            env.cwd.join(name)
        };
        return candidate_in(&candidate, env);
    }

    let separator = if env.windows { ';' } else { ':' };
    let on_path = env
        .path
        .unwrap_or_default()
        .split(separator)
        // Windows tolerates quoted entries: `"C:\Program Files\x";C:\y`.
        .map(|dir| {
            if env.windows {
                dir.trim().trim_matches('"')
            } else {
                dir
            }
        })
        .filter(|dir| !dir.is_empty())
        .find_map(|dir| candidate_in(&Path::new(dir).join(name), env));
    if on_path.is_some() || env.windows {
        return on_path;
    }

    let home_dirs = env
        .home
        .filter(|h| !h.is_empty())
        .into_iter()
        .flat_map(|home| {
            UNIX_HOME_BIN_DIRS
                .iter()
                .map(move |dir| Path::new(home).join(dir))
        });
    let system_dirs = UNIX_SYSTEM_BIN_DIRS.iter().map(PathBuf::from);
    home_dirs
        .chain(system_dirs)
        .find_map(|dir| candidate_in(&dir.join(name), env))
}

/// `base` itself, or on Windows `base` plus the first `PATHEXT` extension that exists.
fn candidate_in(base: &Path, env: &SearchEnv) -> Option<PathBuf> {
    if !env.windows {
        return (env.is_file)(base).then(|| base.to_path_buf());
    }
    // A name that already has an extension is tried as written first. A name without one is
    // never a candidate: Windows cannot start an extensionless file.
    if base.extension().is_some() && (env.is_file)(base) {
        return Some(base.to_path_buf());
    }
    env.pathext
        .filter(|p| !p.trim().is_empty())
        .unwrap_or(DEFAULT_PATHEXT)
        .split(';')
        .map(str::trim)
        .filter(|ext| ext.len() > 1 && ext.starts_with('.'))
        .map(|ext| {
            let mut with_ext = base.as_os_str().to_owned();
            with_ext.push(ext.to_ascii_lowercase());
            PathBuf::from(with_ext)
        })
        .find(|candidate| (env.is_file)(candidate))
}

fn is_path_like(name: &str, windows: bool) -> bool {
    name.contains('/') || (windows && (name.contains('\\') || has_drive_prefix(name)))
}

fn is_absolute(name: &str, windows: bool) -> bool {
    if !windows {
        return name.starts_with('/');
    }
    let rooted = |s: &str| s.starts_with('\\') || s.starts_with('/');
    rooted(name) || (has_drive_prefix(name) && rooted(&name[2..]))
}

/// Whether `cmd.exe` would take `dir` for a UNC path: anything that starts with two separators,
/// `\\?\C:\…` included.
fn is_unc(dir: &Path) -> bool {
    let dir = dir.to_string_lossy();
    let mut chars = dir.chars();
    let mut separator = || matches!(chars.next(), Some('\\' | '/'));
    separator() && separator()
}

fn has_drive_prefix(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// The shell a terminal opens when the profile names no program.
///
/// Windows: PowerShell 7 if it is installed, else Windows PowerShell. Unix: `$SHELL`, else
/// `/bin/sh`.
pub fn default_shell(env: &SearchEnv, shell_var: Option<&str>) -> PathBuf {
    if env.windows {
        return powershell(env);
    }
    match shell_var.map(str::trim).filter(|s| !s.is_empty()) {
        Some(shell) => PathBuf::from(shell),
        None => PathBuf::from("/bin/sh"),
    }
}

fn powershell(env: &SearchEnv) -> PathBuf {
    find_program("pwsh.exe", env)
        .or_else(|| find_program("powershell.exe", env))
        // Not on PATH (a stripped environment): let CreateProcess look in the system directory.
        .unwrap_or_else(|| PathBuf::from("powershell.exe"))
}

/// Resolve `program` and wrap it in an interpreter if it is a script shim.
///
/// - `""` → the platform's default shell, with `args` passed to it.
/// - `x.cmd` / `x.bat` → `cmd.exe /d /e:ON /v:OFF /c %CC_PTY_CMDLINE%`, with the batch file's
///   command line in that variable. Passing it on `cmd.exe`'s own command line is not possible:
///   the pty layer quotes each argument for `CommandLineToArgvW`, and `cmd /c` does not parse
///   that way — a quoted script path followed by a quoted argument loses its quotes and fails
///   with "'C:\Users\Some' is not recognized". `cmd.exe` expands the variable *after* it has
///   decided how to treat quotes, and never re-scans the expansion for `%VAR%`.
///   In a UNC working directory, which `cmd.exe` cannot have, it is an error.
/// - `x.ps1` → `pwsh -NoLogo -File x.ps1 …`. The user's execution policy is left alone.
/// - anything else is started directly.
pub fn plan_launch(
    program: &str,
    args: &[String],
    env: &SearchEnv,
    shell_var: Option<&str>,
    comspec: Option<&str>,
) -> Result<Launch, String> {
    if program.is_empty() {
        return Ok(Launch {
            program: default_shell(env, shell_var),
            args: args.to_vec(),
            env: Vec::new(),
        });
    }

    let resolved =
        find_program(program, env).ok_or_else(|| format!("program not found: {program}"))?;
    let extension = resolved
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);

    match extension.as_deref() {
        // `cmd.exe` will not have a UNC working directory. It does not fail: it prints a notice and
        // runs the script in the Windows directory instead.
        Some("cmd" | "bat") if env.windows && is_unc(env.cwd) => Err(format!(
            "{program} is a batch file, which Windows cannot run in the network folder {}. \
             Start it from a path with a drive letter: map the share to a drive and use that.",
            env.cwd.display()
        )),
        Some("cmd" | "bat") if env.windows => Ok(Launch {
            program: PathBuf::from(
                comspec
                    .map(str::trim)
                    .filter(|c| !c.is_empty())
                    .unwrap_or("cmd.exe"),
            ),
            args: ["/d", "/e:ON", "/v:OFF", "/c"]
                .into_iter()
                .map(str::to_owned)
                .chain([format!("%{BAT_COMMAND_LINE_VAR}%")])
                .collect(),
            env: vec![(
                BAT_COMMAND_LINE_VAR.to_owned(),
                bat_command_line(&resolved, args)?,
            )],
        }),
        Some("ps1") if env.windows => Ok(Launch {
            program: powershell(env),
            args: ["-NoLogo", "-File"]
                .into_iter()
                .map(str::to_owned)
                .chain([resolved.to_string_lossy().into_owned()])
                .chain(args.iter().cloned())
                .collect(),
            env: Vec::new(),
        }),
        _ => Ok(Launch {
            program: resolved,
            args: args.to_vec(),
            env: Vec::new(),
        }),
    }
}

/// The command line `cmd.exe` runs for a batch file: `"script" arg "arg with space" …`.
///
/// Quoting follows the Rust standard library's batch-file rules (the fix for CVE-2024-24576):
/// anything but a short list of plainly safe characters gets the argument quoted, and an
/// embedded `"` is doubled so `cmd.exe`'s quote state and the final program's stay in step.
fn bat_command_line(script: &Path, args: &[String]) -> Result<String, String> {
    let script = script.to_string_lossy();
    if script.contains('"') || script.contains(['\r', '\n']) {
        return Err(format!("cannot launch a script with this path: {script}"));
    }
    let mut line = format!("\"{script}\"");
    for arg in args {
        if arg.contains(['\r', '\n', '\0']) {
            return Err("a batch file argument cannot contain a line break".to_owned());
        }
        line.push(' ');
        append_bat_arg(&mut line, arg);
    }
    if line.chars().count() > BAT_COMMAND_LINE_MAX {
        return Err("the command line is too long for cmd.exe".to_owned());
    }
    Ok(line)
}

fn append_bat_arg(line: &mut String, arg: &str) {
    const SAFE: &str = r"#$*+-./:?@\_";
    let quote = arg.is_empty()
        || arg.ends_with('\\')
        || arg
            .chars()
            .any(|c| !(c.is_ascii_alphanumeric() || SAFE.contains(c)) || c.is_control());
    if !quote {
        line.push_str(arg);
        return;
    }

    line.push('"');
    let mut backslashes = 0usize;
    for c in arg.chars() {
        if c == '\\' {
            backslashes += 1;
        } else {
            if c == '"' {
                // Backslashes before a quote are doubled; the quote itself is doubled.
                line.extend(std::iter::repeat('\\').take(backslashes));
                line.push('"');
            }
            backslashes = 0;
        }
        line.push(c);
    }
    // Trailing backslashes must not escape the closing quote.
    line.extend(std::iter::repeat('\\').take(backslashes));
    line.push('"');
}

/// The real-filesystem `is_file` for [`SearchEnv`]: a regular file, and on Unix an executable one.
pub fn is_launchable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    /// A fake filesystem: exactly these paths are launchable files.
    struct Files(HashSet<PathBuf>);

    impl Files {
        fn new(paths: &[PathBuf]) -> Self {
            Self(paths.iter().cloned().collect())
        }
        fn has(&self) -> impl Fn(&Path) -> bool + '_ {
            move |p: &Path| self.0.contains(p)
        }
    }

    fn file(dir: &str, name: &str) -> PathBuf {
        Path::new(dir).join(name)
    }

    fn win<'a>(
        path: &'a str,
        pathext: Option<&'a str>,
        is_file: &'a dyn Fn(&Path) -> bool,
    ) -> SearchEnv<'a> {
        SearchEnv {
            windows: true,
            path: Some(path),
            pathext,
            home: None,
            cwd: Path::new("proj"),
            is_file,
        }
    }

    fn unix<'a>(
        path: &'a str,
        home: Option<&'a str>,
        is_file: &'a dyn Fn(&Path) -> bool,
    ) -> SearchEnv<'a> {
        SearchEnv {
            windows: false,
            path: Some(path),
            pathext: None,
            home,
            cwd: Path::new("/work/proj"),
            is_file,
        }
    }

    const NPM: &str = r"C:\Users\me\AppData\Roaming\npm";
    const BIN: &str = r"C:\tools\bin";
    const PATHEXT: &str = ".COM;.EXE;.BAT;.CMD;.VBS;.JS";

    #[test]
    fn windows_finds_the_cmd_shim_and_never_the_extensionless_script() {
        // What `npm install -g` leaves behind: `claude` (a sh script), `claude.cmd`, `claude.ps1`.
        let files = Files::new(&[
            file(NPM, "claude"),
            file(NPM, "claude.cmd"),
            file(NPM, "claude.ps1"),
        ]);
        let has = files.has();
        let env = win(NPM, Some(PATHEXT), &has);
        assert_eq!(find_program("claude", &env), Some(file(NPM, "claude.cmd")));
    }

    #[test]
    fn windows_path_order_beats_pathext_order() {
        // `.EXE` comes before `.CMD` in PATHEXT, but the npm directory comes first on PATH.
        let files = Files::new(&[file(NPM, "claude.cmd"), file(BIN, "claude.exe")]);
        let has = files.has();
        let path = format!("{NPM};{BIN}");
        assert_eq!(
            find_program("claude", &win(&path, Some(PATHEXT), &has)),
            Some(file(NPM, "claude.cmd"))
        );
        let path = format!("{BIN};{NPM}");
        assert_eq!(
            find_program("claude", &win(&path, Some(PATHEXT), &has)),
            Some(file(BIN, "claude.exe"))
        );
    }

    #[test]
    fn windows_pathext_order_decides_within_one_directory() {
        let files = Files::new(&[file(BIN, "tool.cmd"), file(BIN, "tool.exe")]);
        let has = files.has();
        assert_eq!(
            find_program("tool", &win(BIN, Some(PATHEXT), &has)),
            Some(file(BIN, "tool.exe"))
        );
        assert_eq!(
            find_program("tool", &win(BIN, Some(".CMD;.EXE"), &has)),
            Some(file(BIN, "tool.cmd"))
        );
    }

    #[test]
    fn windows_accepts_a_name_that_already_has_its_extension() {
        let files = Files::new(&[
            file(BIN, "tool.cmd"),
            file(BIN, "tool.exe"),
            file(BIN, "run.ps1"),
        ]);
        let has = files.has();
        let env = win(BIN, Some(PATHEXT), &has);
        assert_eq!(find_program("tool.cmd", &env), Some(file(BIN, "tool.cmd")));
        // `.ps1` is not in PATHEXT, so only the explicit name finds it.
        assert_eq!(find_program("run.ps1", &env), Some(file(BIN, "run.ps1")));
        assert_eq!(find_program("run", &env), None);
        // A dotted name that is not the whole file name still gets PATHEXT applied.
        let files = Files::new(&[file(BIN, "python3.12.exe")]);
        let has = files.has();
        assert_eq!(
            find_program("python3.12", &win(BIN, Some(PATHEXT), &has)),
            Some(file(BIN, "python3.12.exe"))
        );
    }

    #[test]
    fn windows_path_parsing_tolerates_quotes_blanks_and_a_missing_pathext() {
        let files = Files::new(&[file(r"C:\Program Files\x", "tool.exe")]);
        let has = files.has();
        let path = format!(r#";;{BIN}; "C:\Program Files\x" ;"#);
        assert_eq!(
            find_program("tool", &win(&path, None, &has)),
            Some(file(r"C:\Program Files\x", "tool.exe")),
            "the default PATHEXT applies when the variable is unset"
        );
        assert_eq!(
            find_program("tool", &win(&path, Some("  "), &has)),
            Some(file(r"C:\Program Files\x", "tool.exe"))
        );
        assert_eq!(find_program("missing", &win(&path, None, &has)), None);
        assert_eq!(find_program("", &win(&path, None, &has)), None);

        let none = |_: &Path| false;
        let no_path = SearchEnv {
            path: None,
            ..win("", None, &none)
        };
        assert_eq!(find_program("tool", &no_path), None);
    }

    #[test]
    fn windows_does_not_search_the_working_directory_for_a_bare_name() {
        // A repository containing `claude.cmd` must not hijack the launch.
        let files = Files::new(&[Path::new("proj").join("claude.cmd")]);
        let has = files.has();
        assert_eq!(find_program("claude", &win(BIN, Some(PATHEXT), &has)), None);
    }

    #[test]
    fn windows_paths_are_used_as_given_or_relative_to_the_working_directory() {
        let abs = r"C:\tools\bin\tool.exe";
        let files = Files::new(&[
            PathBuf::from(abs),
            PathBuf::from(r"C:\tools\bin\shim.cmd"),
            Path::new("proj").join(r".\scripts\run.cmd"),
        ]);
        let has = files.has();
        let env = win("", Some(PATHEXT), &has);
        assert_eq!(find_program(abs, &env), Some(PathBuf::from(abs)));
        // PATHEXT completes a path too.
        assert_eq!(
            find_program(r"C:\tools\bin\shim", &env),
            Some(PathBuf::from(r"C:\tools\bin\shim.cmd"))
        );
        assert_eq!(
            find_program(r".\scripts\run", &env),
            Some(Path::new("proj").join(r".\scripts\run.cmd"))
        );
        assert_eq!(find_program(r"C:\nope\tool.exe", &env), None);
    }

    #[test]
    fn unix_searches_path_in_order_and_then_the_usual_install_directories() {
        let files = Files::new(&[
            file("/usr/bin", "git"),
            file("/opt/x/bin", "git"),
            file("/home/me/.local/bin", "claude"),
            file("/opt/homebrew/bin", "codex"),
        ]);
        let has = files.has();
        let env = unix("/opt/x/bin::/usr/bin", Some("/home/me"), &has);
        assert_eq!(find_program("git", &env), Some(file("/opt/x/bin", "git")));
        // Not on the (minimal, GUI-launched) PATH, but where the installer puts it.
        assert_eq!(
            find_program("claude", &env),
            Some(file("/home/me/.local/bin", "claude"))
        );
        assert_eq!(
            find_program("codex", &env),
            Some(file("/opt/homebrew/bin", "codex"))
        );
        assert_eq!(find_program("nope", &env), None);
        // No PATHEXT games on Unix.
        let files = Files::new(&[file("/usr/bin", "tool.exe")]);
        let has = files.has();
        assert_eq!(find_program("tool", &unix("/usr/bin", None, &has)), None);
    }

    #[test]
    fn unix_paths_are_used_as_given_or_relative_to_the_working_directory() {
        let files = Files::new(&[
            PathBuf::from("/opt/agent/bin/agent"),
            Path::new("/work/proj").join("./tools/agent"),
        ]);
        let has = files.has();
        let env = unix("/usr/bin", None, &has);
        assert_eq!(
            find_program("/opt/agent/bin/agent", &env),
            Some(PathBuf::from("/opt/agent/bin/agent"))
        );
        assert_eq!(
            find_program("./tools/agent", &env),
            Some(Path::new("/work/proj").join("./tools/agent"))
        );
        assert_eq!(find_program("/nope/agent", &env), None);
    }

    #[test]
    fn the_default_shell_follows_the_platform() {
        // Windows: PowerShell 7 when installed, else Windows PowerShell, else by bare name.
        let files = Files::new(&[file(BIN, "pwsh.exe"), file(BIN, "powershell.exe")]);
        let has = files.has();
        assert_eq!(
            default_shell(&win(BIN, Some(PATHEXT), &has), Some("/bin/zsh")),
            file(BIN, "pwsh.exe")
        );
        let files = Files::new(&[file(BIN, "powershell.exe")]);
        let has = files.has();
        assert_eq!(
            default_shell(&win(BIN, Some(PATHEXT), &has), None),
            file(BIN, "powershell.exe")
        );
        let none = |_: &Path| false;
        assert_eq!(
            default_shell(&win(BIN, Some(PATHEXT), &none), None),
            PathBuf::from("powershell.exe")
        );

        // Unix: $SHELL, else /bin/sh.
        assert_eq!(
            default_shell(&unix("/usr/bin", None, &none), Some("/bin/zsh")),
            PathBuf::from("/bin/zsh")
        );
        assert_eq!(
            default_shell(&unix("/usr/bin", None, &none), Some("  ")),
            PathBuf::from("/bin/sh")
        );
        assert_eq!(
            default_shell(&unix("/usr/bin", None, &none), None),
            PathBuf::from("/bin/sh")
        );
    }

    fn strings(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn an_empty_program_launches_the_default_shell_with_the_given_arguments() {
        let files = Files::new(&[file(BIN, "pwsh.exe")]);
        let has = files.has();
        let launch = plan_launch(
            "",
            &strings(&["-NoProfile"]),
            &win(BIN, Some(PATHEXT), &has),
            None,
            None,
        )
        .unwrap();
        assert_eq!(
            launch,
            Launch {
                program: file(BIN, "pwsh.exe"),
                args: strings(&["-NoProfile"]),
                env: vec![],
            }
        );
    }

    #[test]
    fn a_cmd_shim_is_run_through_cmd_exe_with_its_command_line_in_the_environment() {
        let files = Files::new(&[file(NPM, "claude.cmd")]);
        let has = files.has();
        let env = win(NPM, Some(PATHEXT), &has);
        let args = strings(&["--resume", "0b1c-uuid"]);

        let launch = plan_launch(
            "claude",
            &args,
            &env,
            None,
            Some(r"C:\Windows\System32\cmd.exe"),
        )
        .unwrap();
        assert_eq!(
            launch.program,
            PathBuf::from(r"C:\Windows\System32\cmd.exe")
        );
        assert_eq!(
            launch.args,
            strings(&["/d", "/e:ON", "/v:OFF", "/c", "%CC_PTY_CMDLINE%"])
        );
        let script = file(NPM, "claude.cmd");
        assert_eq!(
            launch.env,
            vec![(
                "CC_PTY_CMDLINE".to_owned(),
                format!("\"{}\" --resume 0b1c-uuid", script.display())
            )]
        );

        // No ComSpec: by name. And `.bat` is treated the same.
        let files = Files::new(&[file(NPM, "old.bat")]);
        let has = files.has();
        let launch = plan_launch("old", &[], &win(NPM, Some(PATHEXT), &has), None, None).unwrap();
        assert_eq!(launch.program, PathBuf::from("cmd.exe"));
        assert_eq!(
            launch.env[0].1,
            format!("\"{}\"", file(NPM, "old.bat").display())
        );
    }

    #[test]
    fn a_batch_file_is_refused_in_a_unc_folder_and_nothing_else_is() {
        let files = Files::new(&[
            file(BIN, "shim.cmd"),
            file(BIN, "old.BAT"),
            file(BIN, "real.exe"),
            file(BIN, "run.ps1"),
            file(BIN, "pwsh.exe"),
        ]);
        let has = files.has();
        let plan = |program: &str, cwd: &str| {
            let env = SearchEnv {
                cwd: Path::new(cwd),
                ..win(BIN, Some(PATHEXT), &has)
            };
            plan_launch(program, &[], &env, None, None)
        };

        for unc in [
            r"\\server\share\my repo",
            "//server/share/my repo",
            r"\/server\share",
            r"\\wsl$\Ubuntu\home",
            r"\\?\C:\work",
            r"\\?\UNC\server\share",
        ] {
            for program in ["shim", "shim.cmd", "old.BAT"] {
                let err = plan(program, unc).unwrap_err();
                assert!(err.contains(unc), "which folder: {err}");
                assert!(err.contains(program), "which program: {err}");
                assert!(err.contains("drive letter"), "what to do: {err}");
            }
            // PowerShell and real executables are at home there, as is the default shell.
            for program in ["real", "run.ps1", ""] {
                assert!(plan(program, unc).is_ok(), "{program} in {unc}");
            }
        }
        for local in [
            r"C:\work\a & b 100% ^!('x')",
            "D:/work/été",
            r"Z:\",
            r"\rooted",
            "proj",
            "",
        ] {
            assert!(plan("shim", local).is_ok(), "{local}");
        }

        // On Unix two leading slashes are just a path.
        let files = Files::new(&[file("/usr/bin", "x.cmd")]);
        let has = files.has();
        let env = SearchEnv {
            cwd: Path::new("//work"),
            ..unix("/usr/bin", None, &has)
        };
        assert!(plan_launch("x.cmd", &[], &env, None, None).is_ok());
    }

    #[test]
    fn a_ps1_script_is_run_through_powershell() {
        let files = Files::new(&[file(BIN, "run.ps1"), file(BIN, "pwsh.exe")]);
        let has = files.has();
        let launch = plan_launch(
            "run.ps1",
            &strings(&["-Flag", "a b"]),
            &win(BIN, Some(PATHEXT), &has),
            None,
            None,
        )
        .unwrap();
        assert_eq!(launch.program, file(BIN, "pwsh.exe"));
        assert_eq!(
            launch.args,
            vec![
                "-NoLogo".to_owned(),
                "-File".to_owned(),
                file(BIN, "run.ps1").to_string_lossy().into_owned(),
                "-Flag".to_owned(),
                "a b".to_owned(),
            ]
        );
        assert!(launch.env.is_empty());
    }

    #[test]
    fn a_real_executable_is_started_directly_and_a_missing_one_is_an_error() {
        let files = Files::new(&[file(BIN, "claude.exe"), file("/usr/bin", "claude.cmd")]);
        let has = files.has();
        let launch = plan_launch(
            "claude",
            &strings(&["--resume", "x"]),
            &win(BIN, Some(PATHEXT), &has),
            None,
            None,
        )
        .unwrap();
        assert_eq!(
            launch,
            Launch {
                program: file(BIN, "claude.exe"),
                args: strings(&["--resume", "x"]),
                env: vec![],
            }
        );

        // On Unix a file that happens to be called `.cmd` is just a file.
        let launch =
            plan_launch("claude.cmd", &[], &unix("/usr/bin", None, &has), None, None).unwrap();
        assert_eq!(launch.program, file("/usr/bin", "claude.cmd"));
        assert!(launch.env.is_empty());

        let err = plan_launch("nope", &[], &win(BIN, Some(PATHEXT), &has), None, None).unwrap_err();
        assert!(err.contains("nope"), "{err}");
    }

    #[test]
    fn batch_arguments_are_quoted_for_cmd_exe() {
        let line = |args: &[&str]| bat_command_line(Path::new(r"C:\a b\x.cmd"), &strings(args));
        assert_eq!(line(&[]).unwrap(), r#""C:\a b\x.cmd""#);
        // Plain arguments stay bare; anything else is quoted.
        assert_eq!(
            line(&["--resume", "0b1c-uuid", r"C:\dir\file.txt"]).unwrap(),
            r#""C:\a b\x.cmd" --resume 0b1c-uuid C:\dir\file.txt"#
        );
        assert_eq!(
            line(&["a b", "c&d", "50%", "x=y", "", "^", "(p)"]).unwrap(),
            r#""C:\a b\x.cmd" "a b" "c&d" "50%" "x=y" "" "^" "(p)""#
        );
        // An embedded quote is doubled, with the backslashes before it doubled too.
        assert_eq!(
            line(&[r#"say "hi""#, r#"a\"b"#]).unwrap(),
            r#""C:\a b\x.cmd" "say ""hi""" "a\\""b""#
        );
        // A trailing backslash must not swallow the closing quote.
        assert_eq!(
            line(&[r"C:\dir\", r"C:\my dir\"]).unwrap(),
            r#""C:\a b\x.cmd" "C:\dir\\" "C:\my dir\\""#
        );
        assert!(line(&["two\nlines"]).is_err());
        assert!(line(&[&"x".repeat(9000)]).is_err());
        assert!(bat_command_line(Path::new("C:\\a\"b.cmd"), &[]).is_err());
    }
}
