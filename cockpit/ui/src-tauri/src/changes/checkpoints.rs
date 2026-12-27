//! Checkpoints are trees, never commits. Git stages the worktree into a disposable
//! index, including non-ignored new files. The real index and HEAD stay untouched.
use super::*;
use std::sync::Mutex;

#[derive(serde::Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Scope {
    Turn { session_id: String, turn: u32 },
    Session { session_id: String, turn: u32 },
    Base { trees: Option<[String; 2]> },
}

fn prefix(session: &str) -> Result<String, String> {
    if session.is_empty()
        || !session
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("Invalid checkpoint session.".into());
    }
    Ok(format!("refs/vantage/checkpoints/{session}/"))
}

fn command(root: &Path) -> Command {
    let mut cmd = git(root);
    cmd.args([
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.splitIndex=false",
        "-c",
        "submodule.recurse=false",
        "-c",
        "core.untrackedCache=false",
    ]);
    cmd
}

fn output(cmd: Command) -> Result<String, String> {
    let ran = run(cmd, MAX_LISTING_BYTES, GIT_TIMEOUT)?;
    if ran.cut || !ran.status.success() {
        return Err(failure(&ran));
    }
    String::from_utf8(ran.stdout).map_err(|_| "Git returned unreadable paths.".into())
}

fn query(root: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = command(root);
    cmd.args(args);
    Ok(output(cmd)?.trim_end_matches(['\r', '\n']).to_owned())
}

struct Snapshot {
    dir: tempfile::TempDir,
    filters: Vec<String>,
    tree: String,
}

impl Snapshot {
    fn command(&self, root: &Path) -> Command {
        let mut cmd = command(root);
        without_filters(&mut cmd, &self.filters);
        cmd.env("GIT_INDEX_FILE", self.dir.path().join("index"));
        cmd
    }

    fn capture(root: &Path) -> Result<Self, String> {
        let mut snapshot = Self {
            dir: tempfile::tempdir().map_err(|e| e.to_string())?,
            filters: repo_filters(root)?,
            tree: String::new(),
        };
        // Copying also preserves staged additions that match an ignore rule.
        let index = root.join(query(root, &["rev-parse", "--git-path", "index"])?);
        if index.try_exists().map_err(|e| e.to_string())? {
            fs::copy(index, snapshot.dir.path().join("index")).map_err(|e| e.to_string())?;
        }
        let mut add = snapshot.command(root);
        add.args(["add", "-A", "--", "."]);
        output(add)?;
        let mut write = snapshot.command(root);
        write.arg("write-tree");
        snapshot.tree = output(write)?.trim().to_owned();
        Ok(snapshot)
    }
}

pub(crate) fn start(folder: &Path) -> Option<String> {
    let root = repo_root(folder).ok()??;
    Snapshot::capture(&root).ok().map(|s| s.tree)
}

enum Job {
    Complete(String),
    Flush(mpsc::Sender<()>),
}

#[derive(Clone)]
pub(crate) struct Queue(mpsc::Sender<Job>);

impl Queue {
    pub(crate) fn finish(&self, session: String) {
        let _ = self.0.send(Job::Complete(session));
    }

    // Run only on blocking command threads with the channel state unlocked.
    pub(crate) fn flush(&self) {
        let (tx, rx) = mpsc::channel();
        if self.0.send(Job::Flush(tx)).is_ok() {
            let _ = rx.recv();
        }
    }
}

/// One FIFO per open chat, dropped with the channel. Never block the shared
/// helper event reader on Git. The SDK can assign the real session id at init.
pub(crate) fn watch(folder: String) -> Option<Queue> {
    let folder = PathBuf::from(folder);
    if !folder.is_dir() {
        return None;
    }
    let initial = start(&folder);
    let (tx, rx) = mpsc::channel();
    std::thread::Builder::new()
        .name("turn-checkpoints".into())
        .spawn(move || {
            for job in rx {
                match job {
                    Job::Complete(session) => {
                        if let Err(err) = complete(&folder, &session, initial.as_deref()) {
                            log::warn!("Could not save turn checkpoint: {err}");
                        }
                    }
                    Job::Flush(done) => {
                        let _ = done.send(());
                    }
                }
            }
        })
        .ok()?;
    Some(Queue(tx))
}

fn turns(root: &Path, prefix: &str) -> Result<Vec<u32>, String> {
    let refs = query(root, &["for-each-ref", "--format=%(refname)", prefix])?;
    let mut result: Vec<u32> = refs
        .lines()
        .filter_map(|r| r.strip_prefix(prefix)?.parse().ok())
        .collect();
    result.sort_unstable();
    Ok(result)
}

pub(super) fn list(folder: &Path, session: &str) -> Result<Vec<u32>, String> {
    let prefix = prefix(session)?;
    match repo_root(folder)? {
        Some(root) => turns(&root, &prefix),
        None => Ok(vec![]),
    }
}

// Serialise ref allocation and restore. Create-only updates also guard against
// another Vantage instance using the same repository.
static WRITER: Mutex<()> = Mutex::new(());

pub(crate) fn complete(folder: &Path, session: &str, start: Option<&str>) -> Result<(), String> {
    let prefix = prefix(session)?;
    let Some(root) = repo_root(folder)? else {
        return Ok(());
    };
    let tree = Snapshot::capture(&root)?.tree;
    let _guard = WRITER.lock().unwrap_or_else(|e| e.into_inner());
    let save = |turn, oid: &str| {
        query(
            &root,
            &[
                "update-ref",
                "--no-deref",
                &format!("{prefix}{turn}"),
                oid,
                "",
            ],
        )
    };
    let existing = turns(&root, &prefix)?;
    if existing.is_empty() {
        if let Some(initial) = start {
            save(0, initial)?;
        }
    }
    let next = existing
        .last()
        .copied()
        .unwrap_or(0)
        .checked_add(1)
        .ok_or("Too many checkpoints.")?;
    save(next, &tree)?;
    Ok(())
}

fn checkpoint(root: &Path, prefix: &str, turn: u32) -> Result<String, String> {
    query(
        root,
        &["rev-parse", "--verify", &format!("{prefix}{turn}^{{tree}}")],
    )
}

fn comparison(root: &Path, scope: &Scope) -> Result<[String; 2], String> {
    match scope {
        Scope::Base { trees: Some(pair) } => {
            if !pair
                .iter()
                .all(|id| matches!(id.len(), 40 | 64) && id.bytes().all(|b| b.is_ascii_hexdigit()))
            {
                return Err("Invalid comparison.".into());
            }
            Ok(pair.clone())
        }
        Scope::Base { trees: None } => {
            for branch in [
                "refs/remotes/origin/HEAD",
                "refs/heads/main",
                "refs/heads/master",
                "refs/remotes/origin/main",
                "refs/remotes/origin/master",
            ] {
                if let Ok(base) = query(root, &["merge-base", "HEAD", branch]) {
                    return Ok([base, Snapshot::capture(root)?.tree]);
                }
            }
            Err("No common base with origin/HEAD, main or master.".into())
        }
        Scope::Turn { session_id, turn } | Scope::Session { session_id, turn } => {
            let prefix = prefix(session_id)?;
            let from = if matches!(scope, Scope::Turn { .. }) {
                turn.checked_sub(1).ok_or("Select a completed turn.")?
            } else {
                0
            };
            Ok([
                checkpoint(root, &prefix, from)?,
                checkpoint(root, &prefix, *turn)?,
            ])
        }
    }
}

fn root(folder: &Path) -> Result<PathBuf, String> {
    repo_root(folder)?.ok_or_else(|| "This folder isn't in a git repository.".into())
}

pub(super) fn scoped_changes(folder: &Path, scope: &Scope) -> Result<GitChanges, String> {
    let root = root(folder)?;
    let pair = comparison(&root, scope)?;
    let listing = |flag: &str| {
        let mut cmd = command(&root);
        cmd.args(["diff", flag, "-z"])
            .args(DIFF)
            .args(&pair)
            .arg("--");
        output(cmd)
    };
    let counts = parse_numstat(listing("--numstat")?.as_bytes());
    let names = listing("--name-status")?;
    let mut fields = names.split_terminator('\0');
    let mut files = Vec::new();
    while let (Some(status), Some(path)) = (fields.next(), fields.next()) {
        let mut file = entry(path, kind(status), "..");
        match counts.get(path) {
            Some(Some((added, removed))) => {
                file.added = Some(*added);
                file.removed = Some(*removed);
            }
            Some(None) => file.binary = true,
            None => {}
        }
        files.push(file);
        if files.len() > MAX_FILES {
            break;
        }
    }
    let more = files.len() > MAX_FILES;
    files.truncate(MAX_FILES);
    Ok(GitChanges {
        repo: true,
        root: root.to_string_lossy().into_owned(),
        branch: query(&root, &["symbolic-ref", "--short", "HEAD"]).ok(),
        unborn: false,
        files,
        more,
        trees: matches!(scope, Scope::Base { .. }).then_some(pair),
    })
}

pub(super) fn scoped_diff(folder: &Path, scope: &Scope, path: &str) -> Result<FileDiff, String> {
    checked(path)?;
    let root = root(folder)?;
    let mut cmd = command(&root);
    cmd.arg("diff")
        .args(DIFF)
        .args(comparison(&root, scope)?)
        .arg("--")
        .arg(format!(":(literal){path}"));
    let ran = run(cmd, MAX_DIFF_BYTES, GIT_TIMEOUT)?;
    if !ran.status.success() && !ran.cut {
        return Err(failure(&ran));
    }
    Ok(file_diff(path, ran))
}

pub(super) fn revert(folder: &Path, session: &str, turn: u32, latest: u32) -> Result<(), String> {
    let prefix = prefix(session)?;
    let root = root(folder)?;
    let _guard = WRITER.lock().unwrap_or_else(|e| e.into_inner());
    if turns(&root, &prefix)?.last() != Some(&latest) || turn >= latest {
        return Err("Refresh and choose an earlier checkpoint.".into());
    }
    // A second revert starts at the last restored tree. A new completed
    // turn automatically supersedes this cursor without rewriting history.
    let cursor = format!("refs/vantage/restored/{session}/{latest}");
    let from = match query(
        &root,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{cursor}^{{tree}}"),
        ],
    ) {
        Ok(tree) => tree,
        Err(_) => checkpoint(&root, &prefix, latest)?,
    };
    let to = checkpoint(&root, &prefix, turn)?;
    let current = Snapshot::capture(&root)?;
    // Two-tree merge into the scratch index. Git carries unrelated edits forward
    // and checks for overlapping edits and untracked obstructions before writing.
    let mut restore = current.command(&root);
    restore.args(["read-tree", "-m", "-u", &from, &to]);
    output(restore)?;
    query(&root, &["update-ref", "--no-deref", &cursor, &to])
        .map_err(|e| format!("Files restored, but could not record the restore: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn git_checkpoints(
    chats: tauri::State<'_, std::sync::Arc<crate::agent_host::Channels>>,
    folder: String,
    session_id: String,
) -> Result<Vec<u32>, String> {
    let chats = chats.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        chats.flush_checkpoints(&session_id);
        list(Path::new(&folder), &session_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn git_scoped_changes(folder: String, scope: Scope) -> Result<GitChanges, String> {
    tauri::async_runtime::spawn_blocking(move || scoped_changes(Path::new(&folder), &scope))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn git_scoped_diff(
    folder: String,
    scope: Scope,
    path: String,
) -> Result<FileDiff, String> {
    tauri::async_runtime::spawn_blocking(move || scoped_diff(Path::new(&folder), &scope, &path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn git_revert_checkpoint(
    folder: String,
    session_id: String,
    turn: u32,
    latest: u32,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        revert(Path::new(&folder), &session_id, turn, latest)
    })
    .await
    .map_err(|e| e.to_string())?
}
