//! What has changed in a session's folder since the last commit, for the Changes view.
//!
//! Everything comes from `git` itself, run directly (no shell) with its arguments as a list. Git
//! runs in the repository the folder is in, so the whole repository's changes are shown, with
//! paths relative to its top. Each run has a deadline: a git that hangs (a network folder, a lock)
//! is killed, and the view is told so instead of waiting.
//!
//! Git is told not to start anything of the repository's choosing: no file-system monitor, no
//! external diff program, no text conversion filter, and no clean or smudge filter that the
//! repository's own config defines (git would otherwise run one while comparing files, whichever
//! attributes file names it). It does not look inside submodules, which have config of their own.
//! Nor does it fetch an object a partial clone is missing: that would reach the network, with a
//! command (`core.sshCommand`) or a transport the repository's config may name. Git is allowed no
//! transport at all.
//! Filters from the operator's own system and global config, such as Git LFS, still run, as they
//! would for the operator's own git. Git is also told not to take the optional index lock, so
//! looking never gets in the way of an agent that is committing.
//!
//! The view decides whether a folder may be looked at: a folder on another computer is only
//! passed here once the operator has agreed to connect to that computer.

pub(crate) mod checkpoints;

use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

/// How long one git run may take.
pub const GIT_TIMEOUT: Duration = Duration::from_secs(15);
/// Files listed at most; there are `more` when there were others.
pub const MAX_FILES: usize = 2000;
/// A diff is cut after this much text, at the end of a line.
pub const MAX_DIFF_BYTES: usize = 512 * 1024;
/// ...or after this many lines.
pub const MAX_DIFF_LINES: usize = 5000;
/// What is read of a listing (status, numstat) at most.
const MAX_LISTING_BYTES: usize = 16 * 1024 * 1024;
/// Untracked files larger than this are not counted.
const MAX_COUNTED_BYTES: u64 = 2 * 1024 * 1024;
/// Untracked files counted at most; the rest have no counts.
const MAX_COUNTED_FILES: usize = 500;
/// As git does: a file with a NUL byte in its first 8000 bytes is binary.
const BINARY_SNIFF_BYTES: usize = 8000;
/// What is kept of what git says on stderr.
const MAX_STDERR_BYTES: usize = 64 * 1024;

/// Options for every run; with `DIFF` and `without_filters`, they keep git from running anything
/// the repository's config names.
const SAFE: [&str; 6] = [
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.quotepath=off",
    "-c",
    "color.ui=false",
];
/// The diff options every diff here is made with.
const DIFF: [&str; 7] = [
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    // Looking into a submodule's work tree means running git there, under its own config.
    "--ignore-submodules=dirty",
    "--src-prefix=a/",
    "--dst-prefix=b/",
];

/// `git_changes`: the folder's repository and what has changed in it since its last commit.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitChanges {
    /// False when the folder is not in a git repository; then nothing else is filled in.
    pub repo: bool,
    /// The top of the repository, as git writes it.
    pub root: String,
    /// The branch checked out; null when none is (a detached HEAD).
    pub branch: Option<String>,
    /// Nothing has been committed yet: everything is new.
    pub unborn: bool,
    /// Sorted by path.
    pub files: Vec<ChangedFile>,
    /// There were more than `MAX_FILES`; the first ones are listed.
    pub more: bool,
    /// Pin a base comparison so selecting files doesn't restage a moving worktree.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trees: Option<[String; 2]>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FileStatus {
    Modified,
    Added,
    Deleted,
    Untracked,
    Conflicted,
    TypeChanged,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    /// Relative to the repository's top, with forward slashes.
    pub path: String,
    pub status: FileStatus,
    /// Some of the change is in the index.
    pub staged: bool,
    /// Some of the change is only in the working tree.
    pub unstaged: bool,
    /// Lines added and removed since the last commit; null when not counted (binary, too big).
    pub added: Option<u64>,
    pub removed: Option<u64>,
    pub binary: bool,
}

/// `git_diff`: one file's unified diff against the last commit.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    pub path: String,
    /// The unified diff as git writes it; empty when there is no difference, or for a binary file.
    pub text: String,
    pub binary: bool,
    /// The diff was longer than `MAX_DIFF_BYTES` or `MAX_DIFF_LINES` and has been cut.
    pub truncated: bool,
}

/// `git_worktree_create`: a newly created sibling git worktree and its branch.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeResult {
    pub path: String,
    pub branch: String,
}

// ---------------------------------------------------------------------------------------------
// Running git
// ---------------------------------------------------------------------------------------------

struct Run {
    status: ExitStatus,
    stdout: Vec<u8>,
    stderr: String,
    /// More was written than was read.
    cut: bool,
}

fn git(cwd: &Path) -> Command {
    let mut command = Command::new("git");
    command
        .current_dir(cwd)
        .args(SAFE)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        // A list of protocols overrides the config's; there is none named this.
        .env("GIT_ALLOW_PROTOCOL", "none")
        .env("LC_ALL", "C")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        /// Do not flash a console window for git.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

/// Reads at most `limit` bytes, then lets go of the pipe: a writer with more gets an error.
fn read_up_to(mut from: impl Read, limit: usize) -> (Vec<u8>, bool) {
    let mut out = Vec::new();
    let _ = from.by_ref().take(limit as u64 + 1).read_to_end(&mut out);
    let cut = out.len() > limit;
    out.truncate(limit);
    (out, cut)
}

/// Runs git to the end, or kills it at the deadline. Reads at most `limit` bytes of its output.
fn run(mut command: Command, limit: usize, timeout: Duration) -> Result<Run, String> {
    let mut child = command.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "Git isn't installed, or the app can't find it on the PATH.".to_string()
        } else {
            format!("Git could not be started: {e}")
        }
    })?;
    let deadline = Instant::now() + timeout;
    let (out_tx, out_rx) = mpsc::channel();
    let (err_tx, err_rx) = mpsc::channel();
    if let Some(stdout) = child.stdout.take() {
        std::thread::spawn(move || {
            let _ = out_tx.send(read_up_to(stdout, limit));
        });
    }
    if let Some(stderr) = child.stderr.take() {
        std::thread::spawn(move || {
            let _ = err_tx.send(read_up_to(stderr, MAX_STDERR_BYTES).0);
        });
    }
    let too_long = || "Git took too long to answer, so it was stopped.".to_string();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(too_long());
            }
            Err(e) => {
                let _ = child.kill();
                return Err(format!("Git could not be waited for: {e}"));
            }
        }
    };
    // Something git started may still hold the pipes; that is not waited for past the deadline.
    let left = || deadline.saturating_duration_since(Instant::now());
    let (stdout, cut) = out_rx.recv_timeout(left()).map_err(|_| too_long())?;
    let stderr = err_rx.recv_timeout(left()).unwrap_or_default();
    Ok(Run {
        status,
        stdout,
        stderr: String::from_utf8_lossy(&stderr).trim().to_string(),
        cut,
    })
}

/// What git said went wrong, in one line.
fn failure(run: &Run) -> String {
    let said = run
        .stderr
        .lines()
        .map(|l| l.trim_start_matches("fatal: ").trim())
        .find(|l| !l.is_empty())
        .unwrap_or("");
    if said.is_empty() {
        format!("Git stopped with {}.", run.status)
    } else {
        format!("Git said: {said}")
    }
}

/// The top of the repository `folder` is in; None when it is not in one.
fn repo_root(folder: &Path) -> Result<Option<PathBuf>, String> {
    if !folder.is_dir() {
        return Err("The folder isn't there any more.".into());
    }
    let mut command = git(folder);
    command.args(["rev-parse", "--show-toplevel"]);
    let run = run(command, 64 * 1024, GIT_TIMEOUT)?;
    if !run.status.success() {
        if run.stderr.contains("not a git repository") {
            return Ok(None);
        }
        return Err(failure(&run));
    }
    let top = String::from_utf8_lossy(&run.stdout).trim().to_string();
    if top.is_empty() {
        return Err("Git did not say where the repository is.".into());
    }
    Ok(Some(PathBuf::from(top)))
}

/// The filter drivers that the repository's own config defines (its config, the files that includes,
/// and its worktree's): git runs their commands while it compares files.
fn repo_filters(root: &Path) -> Result<Vec<String>, String> {
    let mut command = git(root);
    command.args([
        "config",
        "--show-scope",
        "--name-only",
        "-z",
        "--get-regexp",
        r"^filter\.",
    ]);
    let run = run(command, MAX_LISTING_BYTES, GIT_TIMEOUT)?;
    // 1: none is set.
    let none = run.status.code() == Some(1) && run.stdout.is_empty() && run.stderr.is_empty();
    if none {
        return Ok(Vec::new());
    }
    if !run.status.success() || run.cut {
        return Err(failure(&run));
    }
    parse_filters(&run.stdout)
}

/// `git config --show-scope --name-only -z`: the names of the filters not set by the operator.
fn parse_filters(out: &[u8]) -> Result<Vec<String>, String> {
    let text = std::str::from_utf8(out)
        .map_err(|_| "The repository's settings name a filter that can't be read.".to_string())?;
    let mut fields = text.split('\0');
    let mut names: Vec<String> = Vec::new();
    while let (Some(scope), Some(key)) = (fields.next(), fields.next()) {
        if matches!(scope, "system" | "global" | "command") {
            continue;
        }
        let name = key.strip_prefix("filter.").and_then(|k| k.rsplit_once('.'));
        if let Some((name, _)) = name {
            if !names.iter().any(|n| n == name) {
                names.push(name.to_string());
            }
        }
    }
    Ok(names)
}

/// Switches the filters named off for one run of git: with nothing to run, a filter does nothing.
/// The config comes from the environment, so no name can be mistaken for another option.
fn without_filters(command: &mut Command, names: &[String]) {
    if names.is_empty() {
        return;
    }
    let mut n = 0;
    for name in names {
        for (var, value) in [
            ("clean", ""),
            ("smudge", ""),
            ("process", ""),
            ("required", "false"),
        ] {
            command
                .env(
                    format!("GIT_CONFIG_KEY_{n}"),
                    format!("filter.{name}.{var}"),
                )
                .env(format!("GIT_CONFIG_VALUE_{n}"), value);
            n += 1;
        }
    }
    command.env("GIT_CONFIG_COUNT", n.to_string());
}

/// What to compare with: the last commit, or for a repository without one, the empty tree.
fn base(root: &Path, unborn: Option<bool>) -> Result<String, String> {
    let unborn = match unborn {
        Some(unborn) => unborn,
        None => {
            let mut command = git(root);
            command.args(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
            !run(command, 4096, GIT_TIMEOUT)?.status.success()
        }
    };
    if !unborn {
        return Ok("HEAD".into());
    }
    // Its id depends on the repository's hash, so git is asked for it.
    let mut command = git(root);
    command
        .args(["hash-object", "-t", "tree", "--stdin"])
        .stdin(Stdio::null());
    let run = run(command, 4096, GIT_TIMEOUT)?;
    let id = String::from_utf8_lossy(&run.stdout).trim().to_string();
    if !run.status.success() || id.is_empty() {
        return Err(failure(&run));
    }
    Ok(id)
}

// ---------------------------------------------------------------------------------------------
// Parsing what git writes
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Default, PartialEq)]
struct Status {
    branch: Option<String>,
    unborn: bool,
    files: Vec<ChangedFile>,
}

fn entry(path: &str, status: FileStatus, xy: &str) -> ChangedFile {
    let mut xy = xy.chars();
    let (x, y) = (xy.next().unwrap_or('.'), xy.next().unwrap_or('.'));
    let untracked = status == FileStatus::Untracked;
    ChangedFile {
        path: path.to_string(),
        status,
        staged: !untracked && x != '.',
        unstaged: untracked || y != '.',
        added: None,
        removed: None,
        binary: false,
    }
}

fn kind(xy: &str) -> FileStatus {
    let x = xy.chars().next().unwrap_or('.');
    if x == 'A' {
        FileStatus::Added
    } else if xy.contains('D') {
        FileStatus::Deleted
    } else if xy.contains('T') {
        FileStatus::TypeChanged
    } else {
        FileStatus::Modified
    }
}

/// `git status --porcelain=v2 -z --branch`.
fn parse_status(out: &[u8]) -> Status {
    let text = String::from_utf8_lossy(out);
    let mut records = text.split('\0').filter(|r| !r.is_empty());
    let mut status = Status::default();
    while let Some(record) = records.next() {
        if let Some(head) = record.strip_prefix("# branch.head ") {
            status.branch = (head != "(detached)").then(|| head.to_string());
        } else if let Some(oid) = record.strip_prefix("# branch.oid ") {
            status.unborn = oid == "(initial)";
        } else if let Some(path) = record.strip_prefix("? ") {
            status.files.push(entry(path, FileStatus::Untracked, ".."));
        } else if record.starts_with("1 ") {
            let fields: Vec<&str> = record.splitn(9, ' ').collect();
            if let [_, xy, .., path] = fields[..] {
                status.files.push(entry(path, kind(xy), xy));
            }
        } else if record.starts_with("2 ") {
            // Renames are turned off, but should one come, its old path is the next record.
            let fields: Vec<&str> = record.splitn(10, ' ').collect();
            if let [_, xy, .., path] = fields[..] {
                status.files.push(entry(path, kind(xy), xy));
            }
            records.next();
        } else if record.starts_with("u ") {
            let fields: Vec<&str> = record.splitn(11, ' ').collect();
            if let [_, xy, .., path] = fields[..] {
                status.files.push(entry(path, FileStatus::Conflicted, xy));
            }
        }
    }
    status
}

/// `git diff --numstat -z --no-renames`: (added, removed) by path, None for a binary file.
fn parse_numstat(out: &[u8]) -> HashMap<String, Option<(u64, u64)>> {
    let text = String::from_utf8_lossy(out);
    let mut counts = HashMap::new();
    for record in text.split('\0').filter(|r| !r.is_empty()) {
        let mut parts = record.splitn(3, '\t');
        let (Some(added), Some(removed), Some(path)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let lines = added.parse().ok().zip(removed.parse().ok());
        counts.insert(path.to_string(), lines);
    }
    counts
}

/// Lines in a file that is not tracked yet, all of them added; None when not counted.
fn count_lines(path: &Path) -> Option<(u64, bool)> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_COUNTED_BYTES {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    if bytes[..bytes.len().min(BINARY_SNIFF_BYTES)].contains(&0) {
        return Some((0, true));
    }
    let newlines = bytes.iter().filter(|&&b| b == b'\n').count() as u64;
    let unended = !bytes.is_empty() && !bytes.ends_with(b"\n");
    Some((newlines + u64::from(unended), false))
}

/// A diff cut to `MAX_DIFF_LINES` lines, and whether it was.
fn cut_lines(text: String) -> (String, bool) {
    match text.match_indices('\n').nth(MAX_DIFF_LINES - 1) {
        Some((at, _)) if at + 1 < text.len() => (text[..=at].to_string(), true),
        _ => (text, false),
    }
}

/// What git wrote, as text that ends at a line: what was cut off may have ended mid-line.
fn whole_lines(mut out: Vec<u8>, cut: bool) -> String {
    if cut {
        let end = out.iter().rposition(|&b| b == b'\n').map_or(0, |at| at + 1);
        out.truncate(end);
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn is_binary_diff(text: &str) -> bool {
    text.lines()
        .take_while(|l| !l.starts_with("@@"))
        .any(|l| l.starts_with("Binary files ") || l == "GIT binary patch")
}

/// A path from the view: relative, and inside the repository.
fn checked(path: &str) -> Result<&Path, String> {
    let p = Path::new(path);
    let plain = !path.is_empty()
        && !path.contains('\0')
        && p.components().all(|c| matches!(c, Component::Normal(_)));
    if plain {
        Ok(p)
    } else {
        Err("That isn't a file in this repository.".into())
    }
}

// ---------------------------------------------------------------------------------------------
// The two questions
// ---------------------------------------------------------------------------------------------

pub fn changes(folder: &Path) -> Result<GitChanges, String> {
    let Some(root) = repo_root(folder)? else {
        return Ok(GitChanges {
            repo: false,
            root: String::new(),
            branch: None,
            unborn: false,
            files: Vec::new(),
            more: false,
            trees: None,
        });
    };

    let filters = repo_filters(&root)?;
    let mut command = git(&root);
    command.args([
        "status",
        "--porcelain=v2",
        "-z",
        "--branch",
        "--untracked-files=all",
        "--no-renames",
        "--ignore-submodules=dirty",
    ]);
    without_filters(&mut command, &filters);
    let listed = run(command, MAX_LISTING_BYTES, GIT_TIMEOUT)?;
    if !listed.status.success() && !listed.cut {
        return Err(failure(&listed));
    }
    let Status {
        branch,
        unborn,
        mut files,
    } = parse_status(&listed.stdout);

    let mut command = git(&root);
    command
        .args(["diff", "--numstat", "-z"])
        .args(DIFF)
        .arg(base(&root, Some(unborn))?);
    without_filters(&mut command, &filters);
    let counted = run(command, MAX_LISTING_BYTES, GIT_TIMEOUT)?;
    if !counted.status.success() && !counted.cut {
        return Err(failure(&counted));
    }
    let counts = parse_numstat(&counted.stdout);

    files.sort_by(|a, b| a.path.cmp(&b.path));
    let more = listed.cut || files.len() > MAX_FILES;
    files.truncate(MAX_FILES);
    let mut untracked_counted = 0;
    for file in &mut files {
        let lines = if file.status == FileStatus::Untracked {
            if untracked_counted >= MAX_COUNTED_FILES {
                continue;
            }
            untracked_counted += 1;
            match count_lines(&root.join(&file.path)) {
                Some((_, true)) => None,
                Some((n, false)) => Some((n, 0)),
                None => continue,
            }
        } else {
            match counts.get(&file.path) {
                Some(lines) => *lines,
                None => continue,
            }
        };
        file.binary = lines.is_none();
        if let Some((added, removed)) = lines {
            file.added = Some(added);
            file.removed = Some(removed);
        }
    }

    Ok(GitChanges {
        repo: true,
        root: root.to_string_lossy().into_owned(),
        branch,
        unborn,
        files,
        more,
        trees: None,
    })
}

pub fn diff(folder: &Path, path: &str, untracked: bool) -> Result<FileDiff, String> {
    let rel = checked(path)?;
    let Some(root) = repo_root(folder)? else {
        return Err("This folder isn't in a git repository.".into());
    };
    let filters = repo_filters(&root)?;
    let mut command = git(&root);
    without_filters(&mut command, &filters);
    if untracked {
        // Not `is_dir`, which would go through a link, wherever it leads.
        if fs::symlink_metadata(root.join(rel)).is_ok_and(|m| m.is_dir()) {
            return Err(
                "This is a folder with a repository of its own, so its changes aren't shown here."
                    .into(),
            );
        }
        // Git reads /dev/null as nothing on every system, Windows included.
        command
            .args(["diff", "--no-index"])
            .args(DIFF)
            .args(["--", "/dev/null"])
            .arg(rel);
    } else {
        command
            .arg("diff")
            .args(DIFF)
            .arg(base(&root, None)?)
            .arg("--")
            .arg(format!(":(literal){path}"));
    }
    let ran = run(command, MAX_DIFF_BYTES, GIT_TIMEOUT)?;
    // With --no-index, 1 means that there were differences.
    let ok = ran.status.success() || (untracked && ran.status.code() == Some(1));
    if !ok && !ran.cut {
        return Err(failure(&ran));
    }
    Ok(file_diff(path, ran))
}

fn file_diff(path: &str, ran: Run) -> FileDiff {
    let (text, many) = cut_lines(whole_lines(ran.stdout, ran.cut));
    let binary = is_binary_diff(&text);
    FileDiff {
        path: path.to_string(),
        text: if binary { String::new() } else { text },
        binary,
        truncated: !binary && (ran.cut || many),
    }
}

fn sanitize_worktree_slug(name: &str) -> String {
    let mut slug = String::new();
    let mut last_dash = false;
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !slug.is_empty() && !last_dash {
            slug.push('-');
            last_dash = true;
        }
        if slug.len() >= 48 {
            break;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    if slug.is_empty() {
        let secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        format!("lane-{secs}")
    } else {
        slug
    }
}

/// Creates a new sibling git worktree strictly outside the repository tree at
/// `<repo_parent>/<repo_name>-wt/<slug>` on a new `feat/<slug>` branch.
pub fn create_worktree(folder: &Path, name: &str) -> Result<WorktreeResult, String> {
    if folder.as_os_str().is_empty() {
        return Err("A folder is required to create a worktree.".into());
    }
    if crate::reach::walk(
        folder,
        None,
        &crate::reach::link_at,
        &crate::reach::is_network_drive,
    )
    .is_err()
    {
        return Err("Worktrees can only be created for local repositories.".into());
    }
    let Some(root) = repo_root(folder)? else {
        return Err("This folder isn't in a git repository.".into());
    };
    if crate::reach::walk(
        &root,
        None,
        &crate::reach::link_at,
        &crate::reach::is_network_drive,
    )
    .is_err()
    {
        return Err("Worktrees can only be created for local repositories.".into());
    }
    let Some(repo_parent) = root.parent() else {
        return Err("Cannot determine the parent folder for this repository.".into());
    };
    let Some(repo_name) = root
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
    else {
        return Err("Cannot determine the repository name.".into());
    };
    let slug = sanitize_worktree_slug(name);
    let wt_parent = repo_parent.join(format!("{repo_name}-wt"));
    if crate::reach::walk(
        &wt_parent,
        None,
        &crate::reach::link_at,
        &crate::reach::is_network_drive,
    )
    .is_err()
    {
        return Err("Worktrees can only be created on a local drive.".into());
    }
    let target = wt_parent.join(&slug);
    if target.exists() || fs::symlink_metadata(&target).is_ok() {
        return Err(format!(
            "A worktree folder already exists at {}.",
            target.to_string_lossy().replace('\\', "/")
        ));
    }
    fs::create_dir_all(&wt_parent)
        .map_err(|e| format!("Could not create the worktrees folder: {e}"))?;
    let branch = format!("feat/{slug}");
    let filters = repo_filters(&root)?;
    let mut command = git(&root);
    without_filters(&mut command, &filters);
    command
        .args(["worktree", "add", "-b", &branch])
        .arg(&target);
    let ran = run(command, MAX_STDERR_BYTES, GIT_TIMEOUT)?;
    if !ran.status.success() {
        return Err(failure(&ran));
    }
    Ok(WorktreeResult {
        path: target.to_string_lossy().replace('\\', "/"),
        branch,
    })
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

/// `git_changes { folder } -> GitChanges`.
#[tauri::command]
pub async fn git_changes(folder: String) -> Result<GitChanges, String> {
    tauri::async_runtime::spawn_blocking(move || changes(Path::new(&folder)))
        .await
        .map_err(|e| format!("Could not look for changes: {e}"))?
}

/// `git_diff { folder, path, untracked } -> FileDiff`.
#[tauri::command]
pub async fn git_diff(folder: String, path: String, untracked: bool) -> Result<FileDiff, String> {
    tauri::async_runtime::spawn_blocking(move || diff(Path::new(&folder), &path, untracked))
        .await
        .map_err(|e| format!("Could not read the changes: {e}"))?
}

/// `git_worktree_create { folder, name } -> WorktreeResult`.
#[tauri::command]
pub async fn git_worktree_create(folder: String, name: String) -> Result<WorktreeResult, String> {
    tauri::async_runtime::spawn_blocking(move || create_worktree(Path::new(&folder), &name))
        .await
        .map_err(|e| format!("Could not create the worktree: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn tmp() -> PathBuf {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let d = std::env::temp_dir().join(format!("cc-changes-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn has_git() -> bool {
        Command::new("git")
            .arg("--version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }

    /// Runs git in `dir` for a test's setup, with a fixed identity and no global config.
    fn sh(dir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .current_dir(dir)
            .args(["-c", "user.name=Test", "-c", "user.email=test@example.com"])
            .args(["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"])
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    /// A repository on `main` with one commit of `a.txt` and `gone.txt`. None without git.
    fn repo() -> Option<PathBuf> {
        if !has_git() {
            eprintln!("git is not installed; skipping");
            return None;
        }
        let dir = tmp();
        sh(&dir, &["init", "-q", "-b", "main"]);
        sh(&dir, &["config", "core.autocrlf", "false"]);
        fs::write(dir.join("a.txt"), "one\ntwo\nthree\n").unwrap();
        fs::write(dir.join("gone.txt"), "bye\n").unwrap();
        sh(&dir, &["add", "."]);
        sh(&dir, &["commit", "-q", "-m", "first"]);
        Some(dir)
    }

    fn file<'a>(c: &'a GitChanges, path: &str) -> &'a ChangedFile {
        c.files.iter().find(|f| f.path == path).unwrap()
    }

    #[test]
    fn checkpoints_are_optional_and_session_local() {
        let dir = tmp();
        assert!(checkpoints::start(&dir).is_none());
        checkpoints::complete(&dir, "chat", None).unwrap();
        assert!(!dir.join(".git").exists());
        fs::remove_dir_all(dir).unwrap();
        let Some(dir) = repo() else { return };
        assert!(checkpoints::complete(&dir, "../heads/main", None).is_err());
        checkpoints::complete(&dir, "chat", None).unwrap();
        sh(
            &dir,
            &["show-ref", "--verify", "refs/vantage/checkpoints/chat/1"],
        );
        assert!(checkpoints::list(&dir, "other").unwrap().is_empty());
        assert!(checkpoints::revert(&dir, "other", 0, 1).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn queued_checkpoint_is_visible_before_the_next_send() {
        let Some(dir) = repo() else { return };
        let queue = checkpoints::watch(dir.to_string_lossy().into_owned(), || {}).unwrap();
        fs::write(dir.join("a.txt"), "first\n").unwrap();
        queue.finish("assigned-id".into());
        queue.flush();
        assert_eq!(checkpoints::list(&dir, "assigned-id").unwrap(), [0, 1]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn scoped_diffs_compare_frozen_turns_including_new_files() {
        use checkpoints::*;
        let Some(dir) = repo() else { return };
        let a = dir.join("a.txt");
        fs::write(&a, "before\n").unwrap();
        let initial = start(&dir).unwrap();
        fs::write(dir.join("first.txt"), "first\n").unwrap();
        fs::write(&a, "middle\n").unwrap();
        complete(&dir, "chat", Some(&initial)).unwrap();
        fs::write(&a, "after\n").unwrap();
        complete(&dir, "chat", Some(&initial)).unwrap();
        fs::write(&a, "later\n").unwrap();
        assert_eq!(list(&dir, "chat").unwrap(), [0, 1, 2]);
        let turn = Scope::Turn {
            session_id: "chat".into(),
            turn: 2,
        };
        let session = Scope::Session {
            session_id: "chat".into(),
            turn: 2,
        };
        assert_eq!(scoped_changes(&dir, &turn).unwrap().files.len(), 1);
        assert!(scoped_diff(&dir, &turn, "a.txt")
            .unwrap()
            .text
            .contains("-middle\n+after"));
        assert!(scoped_diff(&dir, &session, "a.txt")
            .unwrap()
            .text
            .contains("-before\n+after"));
        let changes = scoped_changes(&dir, &session).unwrap();
        assert_eq!(file(&changes, "first.txt").added, Some(1));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn base_includes_commits_and_worktree_since_divergence() {
        use checkpoints::*;
        let Some(dir) = repo() else { return };
        sh(&dir, &["branch", "feature"]);
        sh(&dir, &["rm", "gone.txt"]);
        sh(&dir, &["commit", "-qm", "on main"]);
        sh(&dir, &["checkout", "-q", "feature"]);
        fs::write(dir.join("a.txt"), "branch\n").unwrap();
        sh(&dir, &["commit", "-qam", "on feature"]);
        fs::write(dir.join("local.txt"), "local\n").unwrap();
        let changes = scoped_changes(&dir, &Scope::Base { trees: None }).unwrap();
        assert_eq!(changes.files.len(), 2);
        fs::remove_file(dir.join("local.txt")).unwrap();
        for path in ["a.txt", "local.txt"] {
            assert_eq!(file(&changes, path).added, Some(1));
            assert!(scoped_diff(
                &dir,
                &Scope::Base {
                    trees: changes.trees.clone()
                },
                path
            )
            .unwrap()
            .text
            .contains("@@"));
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn revert_checks_overlaps_and_preserves_head_index_and_unrelated_files() {
        use checkpoints::*;
        let Some(dir) = repo() else { return };
        let a = dir.join("a.txt");
        let new = dir.join("new.bin");
        let gone = dir.join("gone.txt");
        let index = dir.join(".git/index");
        let head = dir.join(".git/refs/heads/main");
        fs::write(&a, "staged\n").unwrap();
        sh(&dir, &["add", "a.txt"]);
        let staged = fs::read(&index).unwrap();
        let tip = fs::read(&head).unwrap();
        let initial = start(&dir).unwrap();
        fs::write(&a, "first\n").unwrap();
        complete(&dir, "chat", Some(&initial)).unwrap();
        fs::write(&a, "second\n").unwrap();
        fs::write(&new, [0, 1, 2]).unwrap();
        fs::remove_file(&gone).unwrap();
        complete(&dir, "chat", None).unwrap();
        assert!(revert(&dir, "chat", 0, 1).is_err());
        fs::write(&a, "manual\n").unwrap();
        assert!(revert(&dir, "chat", 1, 2).is_err());
        assert!(new.exists() && !gone.exists());
        fs::write(&a, "second\n").unwrap();
        fs::write(dir.join("keep"), "mine").unwrap();
        revert(&dir, "chat", 1, 2).unwrap();
        assert_eq!(fs::read_to_string(&a).unwrap(), "first\n");
        assert_eq!(fs::read_to_string(gone).unwrap(), "bye\n");
        assert!(!new.exists());
        assert_eq!(fs::read_to_string(dir.join("keep")).unwrap(), "mine");
        revert(&dir, "chat", 0, 2).unwrap();
        assert_eq!(fs::read_to_string(&a).unwrap(), "staged\n");
        assert_eq!(fs::read(index).unwrap(), staged);
        assert_eq!(fs::read(head).unwrap(), tip);
        fs::remove_dir_all(dir).unwrap();
    }

    /// Git takes an ignored file for expendable: left to itself it writes over one, and says it
    /// went well.
    #[test]
    fn revert_never_writes_over_a_newer_ignored_file() {
        use checkpoints::*;
        let Some(dir) = repo() else { return };
        let (a, made) = (dir.join("a.txt"), dir.join("made.txt"));
        let initial = start(&dir).unwrap();
        fs::write(&made, "first\n").unwrap();
        complete(&dir, "chat", Some(&initial)).unwrap();
        // The second turn ignores the file, so only the first checkpoint holds it.
        fs::write(dir.join(".gitignore"), "made.txt\n").unwrap();
        fs::write(&a, "second\n").unwrap();
        complete(&dir, "chat", None).unwrap();

        for name in ["made.txt", "Made.txt"] {
            fs::remove_file(&made).unwrap();
            fs::write(dir.join(name), "newer\n").unwrap();
            if !made.exists() {
                // Case counts on this system, so this is another file.
                fs::remove_file(dir.join(name)).unwrap();
                continue;
            }
            let err = revert(&dir, "chat", 1, 2).unwrap_err();
            assert!(err.contains("made.txt"), "{err}");
            assert_eq!(fs::read_to_string(&made).unwrap(), "newer\n");
            // All of the turn or none of it.
            assert_eq!(fs::read_to_string(&a).unwrap(), "second\n");
            assert!(dir.join(".gitignore").exists());
        }

        // The same as in the checkpoint, there is nothing to lose.
        fs::write(&made, "first\n").unwrap();
        revert(&dir, "chat", 1, 2).unwrap();
        assert_eq!(fs::read_to_string(&made).unwrap(), "first\n");
        assert_eq!(fs::read_to_string(&a).unwrap(), "one\ntwo\nthree\n");
        assert!(!dir.join(".gitignore").exists());
        fs::remove_dir_all(dir).unwrap();
    }

    /// Nor does git say so when a newer file has to make way for a folder, or a folder and all that
    /// is in it for a file. It takes those that are not ignored as well.
    #[test]
    fn revert_never_removes_newer_files_to_make_way() {
        use checkpoints::*;
        for ignored in [true, false] {
            let Some(dir) = repo() else { return };
            let (folder, plain) = (dir.join("folder"), dir.join("plain"));
            fs::create_dir(&folder).unwrap();
            fs::write(folder.join("in.txt"), "in\n").unwrap();
            fs::write(&plain, "plain\n").unwrap();
            let initial = start(&dir).unwrap();
            fs::remove_dir_all(&folder).unwrap();
            fs::remove_file(&plain).unwrap();
            if ignored {
                fs::write(dir.join(".gitignore"), "folder\nplain\n").unwrap();
            }
            complete(&dir, "chat", Some(&initial)).unwrap();

            fs::write(&folder, "mine\n").unwrap();
            let err = revert(&dir, "chat", 0, 1).unwrap_err();
            assert!(err.contains("folder"), "{err}");
            assert_eq!(fs::read_to_string(&folder).unwrap(), "mine\n");
            assert!(!plain.exists());
            fs::remove_file(&folder).unwrap();

            fs::create_dir(&plain).unwrap();
            fs::write(plain.join("mine.txt"), "mine\n").unwrap();
            let err = revert(&dir, "chat", 0, 1).unwrap_err();
            assert!(err.contains("plain"), "{err}");
            assert_eq!(
                fs::read_to_string(plain.join("mine.txt")).unwrap(),
                "mine\n"
            );
            assert!(!folder.exists());
            fs::remove_file(plain.join("mine.txt")).unwrap();

            // An empty folder holds nothing to lose.
            revert(&dir, "chat", 0, 1).unwrap();
            assert_eq!(fs::read_to_string(folder.join("in.txt")).unwrap(), "in\n");
            assert_eq!(fs::read_to_string(plain).unwrap(), "plain\n");
            fs::remove_dir_all(dir).unwrap();
        }
    }

    /// What a turn itself put in the way is known, so it does make way.
    #[test]
    fn revert_undoes_a_turn_that_swapped_a_folder_and_a_file_or_changed_a_names_case() {
        use checkpoints::*;
        let Some(dir) = repo() else { return };
        let (folder, plain) = (dir.join("folder"), dir.join("plain"));
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("in.txt"), "in\n").unwrap();
        fs::write(&plain, "plain\n").unwrap();
        fs::write(dir.join("name.txt"), "name\n").unwrap();
        let initial = start(&dir).unwrap();
        fs::remove_dir_all(&folder).unwrap();
        fs::write(&folder, "a file now\n").unwrap();
        fs::remove_file(&plain).unwrap();
        fs::create_dir(&plain).unwrap();
        fs::write(plain.join("in.txt"), "a folder now\n").unwrap();
        // Through another name: a system that ignores case may leave a plain rename undone.
        fs::rename(dir.join("name.txt"), dir.join("other")).unwrap();
        fs::rename(dir.join("other"), dir.join("Name.txt")).unwrap();
        complete(&dir, "chat", Some(&initial)).unwrap();

        // Not once they have been edited, though.
        for (at, turns) in [
            (folder.clone(), "a file now\n"),
            (plain.join("in.txt"), "a folder now\n"),
        ] {
            fs::write(&at, "edited\n").unwrap();
            revert(&dir, "chat", 0, 1).unwrap_err();
            assert_eq!(fs::read_to_string(&at).unwrap(), "edited\n");
            fs::write(&at, turns).unwrap();
        }
        revert(&dir, "chat", 0, 1).unwrap();
        assert_eq!(fs::read_to_string(folder.join("in.txt")).unwrap(), "in\n");
        assert_eq!(fs::read_to_string(plain).unwrap(), "plain\n");
        let names: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        assert!(names.contains(&"name.txt".into()), "{names:?}");
        assert!(!names.contains(&"Name.txt".into()), "{names:?}");
        assert_eq!(fs::read_to_string(dir.join("name.txt")).unwrap(), "name\n");
        fs::remove_dir_all(dir).unwrap();
    }

    /// Where case is ignored, a newer file may be there under another name than the checkpoint's.
    #[test]
    fn revert_never_writes_over_a_newer_file_whose_name_differs_in_case() {
        use checkpoints::*;
        for (old, newer) in [("made.txt", "Made.txt"), ("sub/made.txt", "Sub/made.txt")] {
            let Some(dir) = repo() else { return };
            let (old, newer) = (dir.join(old), dir.join(newer));
            fs::create_dir_all(old.parent().unwrap()).unwrap();
            fs::write(&old, "first\n").unwrap();
            let initial = start(&dir).unwrap();
            fs::remove_file(&old).unwrap();
            if old.parent() != Some(&*dir) {
                fs::remove_dir(old.parent().unwrap()).unwrap();
            }
            complete(&dir, "chat", Some(&initial)).unwrap();

            fs::create_dir_all(newer.parent().unwrap()).unwrap();
            fs::write(&newer, "mine\n").unwrap();
            if old.exists() {
                let err = revert(&dir, "chat", 0, 1).unwrap_err();
                assert!(err.contains("ade.txt"), "{err}");
            } else {
                // Case counts on this system, so this is another file.
                revert(&dir, "chat", 0, 1).unwrap();
            }
            assert_eq!(fs::read_to_string(&newer).unwrap(), "mine\n");
            fs::remove_dir_all(dir).unwrap();
        }
    }

    /// A checkpoint holds only which commit a nested repository is at, not what is in it.
    #[test]
    fn revert_never_removes_a_nested_repository_to_make_way() {
        use checkpoints::*;
        for by_turn in [true, false] {
            let Some(dir) = repo() else { return };
            let plain = dir.join("plain");
            fs::write(&plain, "plain\n").unwrap();
            let initial = start(&dir).unwrap();
            fs::remove_file(&plain).unwrap();
            if !by_turn {
                complete(&dir, "chat", Some(&initial)).unwrap();
            }
            fs::create_dir(&plain).unwrap();
            sh(&plain, &["init", "-q"]);
            fs::write(plain.join("mine.txt"), "mine\n").unwrap();
            sh(&plain, &["add", "."]);
            sh(&plain, &["commit", "-q", "-m", "mine"]);
            if by_turn {
                complete(&dir, "chat", Some(&initial)).unwrap();
            }

            let err = revert(&dir, "chat", 0, 1).unwrap_err();
            assert!(err.contains("plain"), "{err}");
            assert_eq!(
                fs::read_to_string(plain.join("mine.txt")).unwrap(),
                "mine\n"
            );
            assert!(plain.join(".git").exists());
            fs::remove_dir_all(dir).unwrap();
        }
    }

    /// One completed turn, which makes `name`.
    fn turn(dir: &Path, name: &str, start: Option<&str>) {
        fs::write(dir.join(name), format!("{name}\n")).unwrap();
        checkpoints::complete(dir, "chat", start).unwrap();
    }

    /// The files the turns made that are there now.
    fn made(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .filter(|name| name.starts_with("turn-"))
            .collect();
        names.sort();
        names
    }

    #[test]
    fn undone_turns_stay_undone_when_a_later_turn_is_undone() {
        use checkpoints::*;
        // Undone to the checkpoint listed before the last one, or to the number before its own.
        for listed in [true, false] {
            let Some(dir) = repo() else { return };
            let initial = start(&dir).unwrap();
            turn(&dir, "turn-1", Some(&initial));
            turn(&dir, "turn-2", None);
            revert(&dir, "chat", 0, 2).unwrap();
            assert!(made(&dir).is_empty());
            turn(&dir, "turn-3", None);

            let turns = list(&dir, "chat").unwrap();
            let before = if listed { turns[turns.len() - 2] } else { 2 };
            revert(&dir, "chat", before, 3).unwrap();
            assert!(made(&dir).is_empty(), "{:?} came back", made(&dir));
            fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn a_turn_after_a_revert_begins_where_the_revert_left_the_worktree() {
        use checkpoints::*;
        let Some(dir) = repo() else { return };
        let initial = start(&dir).unwrap();
        turn(&dir, "turn-1", Some(&initial));
        turn(&dir, "turn-2", None);
        revert(&dir, "chat", 0, 2).unwrap();
        turn(&dir, "turn-3", None);
        assert_eq!(list(&dir, "chat").unwrap(), [0, 3]);
        // Only its own work is its own: it did not remove what the revert had.
        let session_id = "chat".to_owned();
        let changes = scoped_changes(
            &dir,
            &Scope::Turn {
                session_id,
                turn: 3,
            },
        )
        .unwrap();
        let paths: Vec<&str> = changes.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, ["turn-3"]);
        assert_eq!(file(&changes, "turn-3").status, FileStatus::Added);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn each_turn_is_undone_to_where_it_began_however_often_that_moved() {
        use checkpoints::*;
        let Some(dir) = repo() else { return };
        let initial = start(&dir).unwrap();
        turn(&dir, "turn-1", Some(&initial));
        turn(&dir, "turn-2", None);
        // Back and forth before the next turn: only where it ended up counts.
        revert(&dir, "chat", 0, 2).unwrap();
        revert(&dir, "chat", 1, 2).unwrap();
        assert_eq!(made(&dir), ["turn-1"]);
        assert_eq!(list(&dir, "chat").unwrap(), [0, 1, 2]);
        turn(&dir, "turn-3", None);
        assert_eq!(list(&dir, "chat").unwrap(), [0, 1, 3]);
        turn(&dir, "turn-4", None);
        revert(&dir, "chat", 3, 4).unwrap();
        turn(&dir, "turn-5", None);
        assert_eq!(list(&dir, "chat").unwrap(), [0, 1, 3, 5]);
        assert_eq!(made(&dir), ["turn-1", "turn-3", "turn-5"]);

        // One after the other, back to the start.
        revert(&dir, "chat", 3, 5).unwrap();
        assert_eq!(made(&dir), ["turn-1", "turn-3"]);
        revert(&dir, "chat", 1, 5).unwrap();
        assert_eq!(made(&dir), ["turn-1"]);
        revert(&dir, "chat", 0, 5).unwrap();
        assert!(made(&dir).is_empty());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_clean_repository_has_no_changes() {
        let Some(dir) = repo() else { return };
        let c = changes(&dir).unwrap();
        assert!(c.repo);
        assert_eq!(c.branch.as_deref(), Some("main"));
        assert!(!c.unborn);
        assert!(c.files.is_empty());
        assert!(!c.more);
    }

    #[test]
    fn a_folder_outside_any_repository_says_so() {
        if !has_git() {
            return;
        }
        let dir = tmp();
        // Git looks upward; a temp folder inside a repository would be found to be in it.
        let c = changes(&dir).unwrap();
        if c.repo {
            eprintln!("the temp folder is inside a repository; skipping");
            return;
        }
        assert!(c.files.is_empty());
        assert_eq!(c.branch, None);
    }

    #[test]
    fn a_missing_folder_is_an_error_not_a_hang() {
        let dir = tmp().join("not-here");
        assert_eq!(
            changes(&dir).unwrap_err(),
            "The folder isn't there any more."
        );
    }

    #[test]
    fn staged_unstaged_and_untracked_files_are_listed_with_counts() {
        let Some(dir) = repo() else { return };
        fs::write(dir.join("a.txt"), "one\n2\nthree\nfour\n").unwrap();
        fs::remove_file(dir.join("gone.txt")).unwrap();
        fs::write(dir.join("staged.txt"), "s\n").unwrap();
        sh(&dir, &["add", "staged.txt"]);
        fs::create_dir_all(dir.join("new dir")).unwrap();
        fs::write(dir.join("new dir").join("n.txt"), "x\ny\nz").unwrap();

        let c = changes(&dir).unwrap();
        let paths: Vec<&str> = c.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, ["a.txt", "gone.txt", "new dir/n.txt", "staged.txt"]);

        let a = file(&c, "a.txt");
        assert_eq!(a.status, FileStatus::Modified);
        assert!(!a.staged && a.unstaged);
        assert_eq!((a.added, a.removed), (Some(2), Some(1)));

        let gone = file(&c, "gone.txt");
        assert_eq!(gone.status, FileStatus::Deleted);
        assert_eq!((gone.added, gone.removed), (Some(0), Some(1)));

        let staged = file(&c, "staged.txt");
        assert_eq!(staged.status, FileStatus::Added);
        assert!(staged.staged && !staged.unstaged);
        assert_eq!((staged.added, staged.removed), (Some(1), Some(0)));

        let new = file(&c, "new dir/n.txt");
        assert_eq!(new.status, FileStatus::Untracked);
        assert_eq!((new.added, new.removed), (Some(3), Some(0)));
    }

    #[test]
    fn the_folder_may_be_below_the_top_of_its_repository() {
        let Some(dir) = repo() else { return };
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("a.txt"), "changed\n").unwrap();
        let c = changes(&dir.join("sub")).unwrap();
        assert_eq!(c.files.len(), 1);
        assert_eq!(c.files[0].path, "a.txt");
        let d = diff(&dir.join("sub"), "a.txt", false).unwrap();
        assert!(d.text.contains("+changed\n"), "{}", d.text);
    }

    #[test]
    fn a_tracked_files_diff_is_against_the_last_commit() {
        let Some(dir) = repo() else { return };
        fs::write(dir.join("a.txt"), "one\n2\nthree\n").unwrap();
        let d = diff(&dir, "a.txt", false).unwrap();
        assert!(!d.binary && !d.truncated);
        assert!(d.text.contains("--- a/a.txt\n+++ b/a.txt\n"), "{}", d.text);
        assert!(d.text.contains("@@ -1,3 +1,3 @@\n one\n-two\n+2\n three\n"));
    }

    /// A link to somewhere else is not gone through to see whether it is a folder: it could lead
    /// to another computer.
    #[cfg(windows)]
    #[test]
    fn an_untracked_link_is_not_gone_through() {
        let Some(dir) = repo() else { return };
        let elsewhere = tmp();
        fs::write(elsewhere.join("inside.txt"), "secret\n").unwrap();
        let made = Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(dir.join("link"))
            .arg(&elsewhere)
            .stdout(Stdio::null())
            .status()
            .unwrap();
        assert!(made.success());
        let d = diff(&dir, "link", true);
        let _ = fs::remove_dir(dir.join("link"));
        match d {
            Ok(d) => assert!(!d.text.contains("secret"), "{}", d.text),
            Err(e) => assert!(!e.contains("repository of its own"), "{e}"),
        }
    }

    #[test]
    fn an_untracked_file_is_shown_all_added() {
        let Some(dir) = repo() else { return };
        fs::write(dir.join("fresh.txt"), "hello\nworld\n").unwrap();
        let d = diff(&dir, "fresh.txt", true).unwrap();
        assert!(d.text.contains("+++ b/fresh.txt\n"), "{}", d.text);
        assert!(d.text.contains("@@ -0,0 +1,2 @@\n+hello\n+world\n"));
    }

    #[test]
    fn a_binary_file_is_noted_and_not_counted() {
        let Some(dir) = repo() else { return };
        fs::write(dir.join("pic.bin"), [0u8, 1, 2, 3, 0, 255]).unwrap();
        sh(&dir, &["add", "pic.bin"]);
        fs::write(dir.join("loose.bin"), [9u8, 0, 9]).unwrap();
        let c = changes(&dir).unwrap();
        for path in ["pic.bin", "loose.bin"] {
            let f = file(&c, path);
            assert!(f.binary, "{path}");
            assert_eq!((f.added, f.removed), (None, None));
        }
        let d = diff(&dir, "pic.bin", false).unwrap();
        assert!(d.binary);
        assert!(d.text.is_empty());
        assert!(diff(&dir, "loose.bin", true).unwrap().binary);
    }

    #[test]
    fn a_long_diff_is_cut_at_a_line() {
        let Some(dir) = repo() else { return };
        let long: String = (0..MAX_DIFF_LINES + 100)
            .map(|n| format!("line {n}\n"))
            .collect();
        fs::write(dir.join("a.txt"), long).unwrap();
        let d = diff(&dir, "a.txt", false).unwrap();
        assert!(d.truncated);
        assert!(d.text.ends_with('\n'));
        assert_eq!(d.text.lines().count(), MAX_DIFF_LINES);
    }

    #[test]
    fn a_repository_without_commits_counts_everything_as_new() {
        if !has_git() {
            return;
        }
        let dir = tmp();
        sh(&dir, &["init", "-q", "-b", "start"]);
        fs::write(dir.join("first.txt"), "a\nb\n").unwrap();
        sh(&dir, &["add", "first.txt"]);
        let c = changes(&dir).unwrap();
        assert!(c.repo && c.unborn);
        assert_eq!(c.branch.as_deref(), Some("start"));
        let f = file(&c, "first.txt");
        assert_eq!(f.status, FileStatus::Added);
        assert_eq!((f.added, f.removed), (Some(2), Some(0)));
        let d = diff(&dir, "first.txt", false).unwrap();
        assert!(d.text.contains("+a\n+b\n"), "{}", d.text);
    }

    #[test]
    fn a_detached_head_has_no_branch() {
        let Some(dir) = repo() else { return };
        sh(&dir, &["checkout", "-q", "--detach"]);
        assert_eq!(changes(&dir).unwrap().branch, None);
    }

    #[test]
    fn paths_that_leave_the_repository_are_refused() {
        let Some(dir) = repo() else { return };
        let mut bad = vec!["", "../x", "a/../../x", "/etc/passwd"];
        if cfg!(windows) {
            bad.extend(["C:/Windows/win.ini", "C:x", r"\\host\share\x"]);
        }
        for bad in bad {
            assert!(diff(&dir, bad, false).is_err(), "{bad}");
            assert!(diff(&dir, bad, true).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_path_is_taken_literally_not_as_a_pattern() {
        let Some(dir) = repo() else { return };
        fs::write(dir.join("a.txt"), "changed\n").unwrap();
        // As a pattern it would match a.txt.
        let d = diff(&dir, "?.txt", false).unwrap();
        assert!(d.text.is_empty(), "{}", d.text);
    }

    #[test]
    fn a_hung_git_is_stopped_at_the_deadline() {
        if !has_git() {
            return;
        }
        // `git hash-object --stdin` waits for its input until the pipe closes.
        let dir = tmp();
        let mut command = git(&dir);
        command
            .args(["hash-object", "--stdin"])
            .stdin(Stdio::piped());
        let started = Instant::now();
        let Err(err) = run(command, 1024, Duration::from_millis(300)) else {
            panic!("git was not stopped");
        };
        assert!(err.contains("too long"), "{err}");
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    /// A filter whose clean command notes in `marker` that it ran.
    fn noting_filter(marker: &Path) -> String {
        let at = marker.to_string_lossy().replace('\\', "/");
        format!("sh -c \"echo ran >> '{at}'; cat\"")
    }

    #[test]
    fn a_filter_the_repository_names_is_not_run() {
        let Some(dir) = repo() else { return };
        let marker = tmp().join("ran.log");
        // Defined in a file the repository's config includes, and named outside the tree.
        let extra = tmp().join("extra.cfg");
        let extra = extra.to_string_lossy();
        let filter = noting_filter(&marker);
        sh(
            &dir,
            &["config", "-f", &extra, "filter.evil.clean", &filter],
        );
        sh(
            &dir,
            &["config", "-f", &extra, "filter.evil.required", "true"],
        );
        sh(&dir, &["config", "include.path", &extra]);
        let info = dir.join(".git").join("info");
        fs::create_dir_all(&info).unwrap();
        fs::write(info.join("attributes"), "*.txt filter=evil\n").unwrap();
        // The same size, so that git has to look at what is in it.
        fs::write(dir.join("a.txt"), "one\nTWO\nthree\n").unwrap();
        fs::write(dir.join("fresh.txt"), "new\n").unwrap();

        // Git left to itself runs it.
        sh(&dir, &["diff", "HEAD"]);
        assert!(
            marker.exists(),
            "the filter never ran, so this test shows nothing"
        );
        fs::remove_file(&marker).unwrap();

        let c = changes(&dir).unwrap();
        let a = file(&c, "a.txt");
        assert_eq!((a.added, a.removed), (Some(1), Some(1)));
        let d = diff(&dir, "a.txt", false).unwrap();
        assert!(d.text.contains("-two\n+TWO\n"), "{}", d.text);
        let d = diff(&dir, "fresh.txt", true).unwrap();
        assert!(d.text.contains("+new\n"), "{}", d.text);
        assert!(!marker.exists(), "the repository's filter ran");
    }

    #[test]
    fn a_missing_object_is_not_fetched_with_a_command_the_repository_names() {
        let Some(dir) = repo() else { return };
        let marker = tmp().join("ran.log");
        let at = marker.to_string_lossy().replace('\\', "/");
        // A partial clone whose remote is reached with a command of the repository's choosing.
        sh(&dir, &["config", "core.repositoryformatversion", "1"]);
        sh(&dir, &["config", "extensions.partialClone", "origin"]);
        sh(&dir, &["config", "remote.origin.promisor", "true"]);
        sh(
            &dir,
            &["config", "remote.origin.url", "ssh://example.invalid/x"],
        );
        sh(
            &dir,
            &[
                "config",
                "core.sshCommand",
                &format!("echo ran >> '{at}'; false"),
            ],
        );
        // a.txt as committed is not here, so comparing with it would fetch it.
        let blob = Command::new("git")
            .current_dir(&dir)
            .args(["rev-parse", "HEAD:a.txt"])
            .output()
            .unwrap();
        let blob = String::from_utf8(blob.stdout).unwrap();
        let blob = blob.trim();
        fs::remove_file(dir.join(".git/objects").join(&blob[..2]).join(&blob[2..])).unwrap();
        fs::write(dir.join("a.txt"), "one\nTWO\nthree\n").unwrap();

        // Git left to itself runs it. This machine's own settings are set aside, as they may forbid
        // ssh (a list of protocols overrides the config's), forbid fetching, or name another command.
        let alone = Command::new("git")
            .current_dir(&dir)
            .args(["diff", "--numstat", "HEAD"])
            .env("GIT_ALLOW_PROTOCOL", "ssh")
            .env_remove("GIT_NO_LAZY_FETCH")
            .env_remove("GIT_SSH_COMMAND")
            .output()
            .unwrap();
        assert!(
            marker.exists(),
            "the command never ran, so this test shows nothing: {}",
            String::from_utf8_lossy(&alone.stderr)
        );
        fs::remove_file(&marker).unwrap();

        let _ = changes(&dir);
        let _ = diff(&dir, "a.txt", false);
        assert!(!marker.exists(), "the repository's command ran");
    }

    #[test]
    fn a_submodule_is_not_looked_into() {
        let Some(inner) = repo() else { return };
        let Some(dir) = repo() else { return };
        let inner = inner.to_string_lossy().replace('\\', "/");
        sh(
            &dir,
            &[
                "-c",
                "protocol.file.allow=always",
                "submodule",
                "add",
                "-q",
                &inner,
                "sub",
            ],
        );
        sh(&dir, &["commit", "-q", "-m", "sub"]);
        let marker = tmp().join("ran.log");
        let sub = dir.join("sub");
        sh(
            &sub,
            &["config", "filter.evil.clean", &noting_filter(&marker)],
        );
        let info = dir.join(".git").join("modules").join("sub").join("info");
        fs::create_dir_all(&info).unwrap();
        fs::write(info.join("attributes"), "*.txt filter=evil\n").unwrap();
        fs::write(sub.join("a.txt"), "one\nTWO\nthree\n").unwrap();

        // Git left to itself looks inside, and runs it.
        sh(&dir, &["status", "--porcelain=v2"]);
        assert!(
            marker.exists(),
            "the filter never ran, so this test shows nothing"
        );
        fs::remove_file(&marker).unwrap();

        let c = changes(&dir).unwrap();
        assert!(c.files.is_empty(), "{:?}", c.files);
        assert!(diff(&dir, "sub", false).unwrap().text.is_empty());
        assert!(!marker.exists(), "the submodule's filter ran");
    }

    #[test]
    fn only_the_repositorys_own_filters_are_switched_off() {
        let out =
            b"system\0filter.lfs.clean\0global\0filter.lfs.process\0command\0filter.mine.clean\0\
local\0filter.evil.clean\0local\0filter.evil.required\0worktree\0filter.a.b=c.smudge\0\
local\0filter.clean\0";
        assert_eq!(parse_filters(out).unwrap(), ["evil", "a.b=c"]);
        assert!(parse_filters(b"local\0filter.\xff.clean\0").is_err());
    }

    #[test]
    fn status_records_are_parsed() {
        let out = b"# branch.oid 1234\0# branch.head feat/x\0\
1 .M N... 100644 100644 100644 aaa aaa with space.txt\0\
1 A. N... 000000 100644 100644 000 bbb added.txt\0\
2 R. N... 100644 100644 100644 ccc ccc R100 new.txt\0old.txt\0\
u UU N... 100644 100644 100644 100644 d1 d2 d3 both.txt\0\
? loose.txt\0! ignored.txt\0";
        let s = parse_status(out);
        assert_eq!(s.branch.as_deref(), Some("feat/x"));
        assert!(!s.unborn);
        let got: Vec<(&str, FileStatus, bool, bool)> = s
            .files
            .iter()
            .map(|f| (f.path.as_str(), f.status, f.staged, f.unstaged))
            .collect();
        assert_eq!(
            got,
            [
                ("with space.txt", FileStatus::Modified, false, true),
                ("added.txt", FileStatus::Added, true, false),
                ("new.txt", FileStatus::Modified, true, false),
                ("both.txt", FileStatus::Conflicted, true, true),
                ("loose.txt", FileStatus::Untracked, false, true),
            ]
        );
    }

    #[test]
    fn numstat_records_are_parsed() {
        let counts = parse_numstat(b"3\t1\ta.txt\0-\t-\tpic.png\0");
        assert_eq!(counts["a.txt"], Some((3, 1)));
        assert_eq!(counts["pic.png"], None);
    }

    #[test]
    fn worktree_slug_is_sanitized_safely() {
        assert_eq!(sanitize_worktree_slug("  Neon Audit!!  "), "neon-audit");
        assert_eq!(sanitize_worktree_slug("../../../evil/path"), "evil-path");
        assert_eq!(sanitize_worktree_slug(&"a".repeat(80)).len(), 48);
        assert!(sanitize_worktree_slug("   ---   ").starts_with("lane-"));
    }

    #[test]
    fn create_worktree_creates_sibling_folder_outside_repo_and_rejects_duplicates() {
        let Some(dir) = repo() else { return };
        let repo_name = dir.file_name().unwrap().to_str().unwrap();
        let wt_parent = dir.parent().unwrap().join(format!("{repo_name}-wt"));
        let _ = fs::remove_dir_all(&wt_parent);

        let res = create_worktree(&dir, "My Feature!!").unwrap();
        let wt_path = PathBuf::from(&res.path);
        assert_eq!(res.branch, "feat/my-feature");
        assert!(wt_path.is_dir(), "worktree should exist at {}", res.path);
        assert!(
            !wt_path.starts_with(&dir),
            "worktree must be strictly outside the repo tree"
        );
        assert_eq!(wt_path.parent(), Some(wt_parent.as_path()));
        assert!(wt_path.join("a.txt").is_file());

        // Second creation with the same name fails clearly because the folder exists.
        let dup = create_worktree(&dir, "my-feature").unwrap_err();
        assert!(dup.contains("already exists"), "{dup}");

        let _ = fs::remove_dir_all(&wt_parent);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn create_worktree_rejects_non_repo_folder() {
        if !has_git() {
            return;
        }
        let dir = tmp();
        if repo_root(&dir).ok().flatten().is_some() {
            let _ = fs::remove_dir_all(&dir);
            return;
        }
        let err = create_worktree(&dir, "lane-a").unwrap_err();
        assert!(
            err.contains("not in a git") || err.contains("isn't in a git"),
            "{err}"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn create_worktree_rejects_remote_network_paths() {
        let err =
            create_worktree(Path::new(r"\\attacker.invalid\share\repo"), "lane-a").unwrap_err();
        assert!(err.contains("local"), "{err}");
    }
}
