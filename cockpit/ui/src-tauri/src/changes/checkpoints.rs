//! Checkpoints are trees, never commits. Git stages the worktree into a disposable
//! index, including non-ignored new files. The real index and HEAD stay untouched.
use super::*;
use std::iter::successors;
use std::panic::{catch_unwind, AssertUnwindSafe};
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

    /// Keeps a restore from losing anything that `from` doesn't hold as it is now. Left to itself,
    /// `read-tree` writes over an ignored file, or one whose name differs only in case, without a
    /// word. And where a folder has to go, or a file has to replace a folder, it removes whatever
    /// is there, edited, ignored or a repository of its own: all that is refused here. An ignored
    /// file that only has the name of one of `to`'s is staged, so that git compares the two and
    /// refuses if they differ, as it does for every other file.
    fn protect(&self, root: &Path, from: &str, to: &str) -> Result<(), String> {
        let restored = differences(root, from, to)?;
        let (mut same, mut blocking) = (Vec::new(), Vec::new());
        for path in restored.iter().filter(|d| d.adds_file()).map(|d| &*d.path) {
            // It, or the nearest of the folders it goes in, that is there.
            let there = successors(Some(path), |p| Some(p.rsplit_once('/')?.0))
                .find_map(|p| Some((p, fs::symlink_metadata(root.join(p)).ok()?.is_dir())));
            match there {
                Some((at, false)) if at == path => same.push(path),
                Some((at, true)) if at != path => {}
                Some((at, _)) => blocking.push(at),
                None => {}
            }
        }
        if same.is_empty() && blocking.is_empty() {
            return Ok(());
        }
        // On disk and not in the snapshot: ignored. A folder of nothing else is listed as one.
        let mut others = self.command(root);
        others.args(["ls-files", "--others", "--directory"]);
        others.args(["--no-empty-directory", "-z"]);
        let others = output(others)?;
        let ignored: Vec<&str> = others.split_terminator('\0').collect();
        // Added or edited since `from`. Of a nested repository, `from` holds no more than which
        // commit it was at, so one of those counts even if it is still at that.
        let since = differences(root, from, &self.tree)?;
        let newer = since.iter().filter(|d| d.new != ABSENT);
        let nested = restored.iter().filter(|d| d.old == REPOSITORY);
        let unknown: Vec<&str> = newer.chain(nested).map(|d| &*d.path).collect();
        let lost = |file: &str| {
            Err(format!(
                "'{file}' is in the way and isn't in the last checkpoint, so it would be lost. \
                 Move it, then revert."
            ))
        };
        for place in blocking {
            for file in ignored.iter().chain(&unknown) {
                if within(file, place) {
                    return lost(file);
                } else if within(place, file) {
                    return lost(place);
                }
            }
        }
        let mut stage = Vec::new();
        for path in same {
            if unknown.contains(&path) {
                // Staged under this very name, so git compares it.
            } else if ignored.iter().any(|file| within(path, file)) {
                stage.push(path);
            } else if let Some(file) = unknown.iter().find(|file| within(path, file)) {
                // Another name of a newer file, where case is ignored.
                return lost(file);
            }
            // Or another name of a file that `from` holds. Staging it twice would have git
            // delete it.
        }
        if stage.is_empty() {
            return Ok(());
        }
        let list = self.dir.path().join("paths");
        fs::write(&list, stage.join("\0")).map_err(|e| e.to_string())?;
        let mut update = self.command(root);
        update
            .args(["update-index", "--add", "-z", "--stdin"])
            .stdin(fs::File::open(&list).map_err(|e| e.to_string())?);
        output(update).map(|_| ())
    }
}

/// Git's modes for a path that a tree doesn't have, and for a nested repository.
const ABSENT: &str = "000000";
const REPOSITORY: &str = "160000";

/// A path that differs between two trees, and its mode in each.
struct Difference {
    old: String,
    new: String,
    path: String,
}

impl Difference {
    /// Whether a file is to be written where there was none. Git never writes in a nested
    /// repository, so not for those.
    fn adds_file(&self) -> bool {
        let file = |mode: &str| mode != ABSENT && mode != REPOSITORY;
        file(&self.new) && !file(&self.old)
    }
}

fn differences(root: &Path, from: &str, to: &str) -> Result<Vec<Difference>, String> {
    let mut diff = command(root);
    diff.args(["diff-tree", "-r", "-z", "--raw", "--no-renames"])
        .args(["--ignore-submodules=none", from, to]);
    let listing = output(diff)?;
    let mut fields = listing.split_terminator('\0');
    let mut found = Vec::new();
    // `:<old mode> <new mode> <old id> <new id> <status>`, then the path.
    while let (Some(about), Some(path)) = (fields.next(), fields.next()) {
        let mut modes = about.trim_start_matches(':').split(' ');
        let (Some(old), Some(new)) = (modes.next(), modes.next()) else {
            return Err("Git returned an unreadable comparison.".into());
        };
        found.push(Difference {
            old: old.into(),
            new: new.into(),
            path: path.into(),
        });
    }
    Ok(found)
}

/// Whether `path` is `at` or is in it. Case is ignored, as the file system may.
fn within(path: &str, at: &str) -> bool {
    let (path, at) = (path.trim_end_matches('/'), at.trim_end_matches('/'));
    path.get(..at.len())
        .is_some_and(|start| start.eq_ignore_ascii_case(at))
        && matches!(path.as_bytes().get(at.len()), None | Some(b'/'))
}

pub(crate) fn start(folder: &Path) -> Option<String> {
    let root = repo_root(folder).ok()??;
    Snapshot::capture(&root).ok().map(|s| s.tree)
}

enum Job {
    Begin,
    Complete(String),
    Flush(mpsc::Sender<()>),
}

#[derive(Clone)]
pub(crate) struct Queue(mpsc::Sender<Job>);

impl Queue {
    /// The chat goes on in a new session, as after `/clear`: what is there now is where it starts.
    pub(crate) fn begin(&self) {
        let _ = self.0.send(Job::Begin);
    }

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
/// `saved` is called once for every completed turn and every new session, when
/// its snapshot is taken or could not be: changes are held back until then.
pub(crate) fn watch(folder: String, saved: impl Fn() + Send + 'static) -> Option<Queue> {
    let folder = PathBuf::from(folder);
    if !folder.is_dir() {
        return None;
    }
    let mut initial = start(&folder);
    let (tx, rx) = mpsc::channel();
    std::thread::Builder::new()
        .name("turn-checkpoints".into())
        .spawn(move || {
            for job in rx {
                match job {
                    Job::Begin => {
                        // Without a snapshot it has no start: the last session's is not its own.
                        initial = catch_unwind(|| start(&folder)).unwrap_or_default();
                        saved();
                    }
                    Job::Complete(session) => {
                        // Even a panic must not leave the next turn waiting for good.
                        let save = || complete(&folder, &session, initial.as_deref());
                        let done = catch_unwind(AssertUnwindSafe(save))
                            .unwrap_or_else(|_| Err("the snapshot panicked".into()));
                        if let Err(err) = done {
                            log::warn!("Could not save turn checkpoint: {err}");
                        }
                        saved();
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

/// A session's checkpoints, and its reverts: by the last turn there was, the
/// checkpoint that the worktree was last put back to before another turn ran.
struct History {
    turns: Vec<u32>,
    reverts: HashMap<u32, u32>,
}

/// Records a revert, as a symbolic ref to the checkpoint. Nothing is deleted.
fn revert_ref(session: &str, latest: impl std::fmt::Display) -> String {
    format!("refs/vantage/restored/{session}/{latest}")
}

impl History {
    fn read(root: &Path, session: &str) -> Result<Self, String> {
        let (saved, reverted) = (prefix(session)?, revert_ref(session, ""));
        let format = "--format=%(refname) %(symref)";
        let refs = query(root, &["for-each-ref", format, &saved, &reverted])?;
        let mut history = History {
            turns: Vec::new(),
            reverts: HashMap::new(),
        };
        let number = |name: &str, prefix: &str| name.strip_prefix(prefix)?.parse::<u32>().ok();
        for (name, target) in refs.lines().filter_map(|line| line.split_once(' ')) {
            let revert = number(name, &reverted).zip(number(target, &saved));
            if let Some(turn) = number(name, &saved) {
                history.turns.push(turn);
            } else if let Some((last, to)) = revert {
                history.reverts.insert(last, to);
            }
        }
        history.turns.sort_unstable();
        Ok(history)
    }

    /// The checkpoints that led to `turn`, oldest first. The turn after a revert
    /// began at the checkpoint reverted to, so what that undid is not among them.
    fn until(&self, turn: u32) -> Vec<u32> {
        let mut led: Vec<u32> = Vec::new();
        for &next in self.turns.iter().take_while(|t| **t <= turn) {
            if let Some(&to) = led.last().and_then(|last| self.reverts.get(last)) {
                led.retain(|t| *t <= to);
            }
            led.push(next);
        }
        led
    }
}

pub(crate) fn list(folder: &Path, session: &str) -> Result<Vec<u32>, String> {
    prefix(session)?;
    match repo_root(folder)? {
        Some(root) => Ok(History::read(&root, session)?.until(u32::MAX)),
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
    let existing = History::read(&root, session)?.turns;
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
                // Where it began, which after a revert isn't the number before its own.
                match History::read(root, session_id)?.until(*turn)[..] {
                    [.., before, last] if last == *turn => before,
                    _ => return Err("Select a completed turn.".into()),
                }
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

pub(crate) fn scoped_changes(folder: &Path, scope: &Scope) -> Result<GitChanges, String> {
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

pub(crate) fn scoped_diff(folder: &Path, scope: &Scope, path: &str) -> Result<FileDiff, String> {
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

pub(crate) fn revert(folder: &Path, session: &str, turn: u32, latest: u32) -> Result<(), String> {
    let prefix = prefix(session)?;
    let root = root(folder)?;
    let _guard = WRITER.lock().unwrap_or_else(|e| e.into_inner());
    let history = History::read(&root, session)?;
    let turns = history.until(u32::MAX);
    let stale = || "Refresh and choose an earlier checkpoint.".to_owned();
    if turns.last() != Some(&latest) || turn >= latest {
        return Err(stale());
    }
    // A turn that was undone before the last one stands for the checkpoint it was
    // undone to: going back to it must not bring its edits back.
    let earlier = turns.iter().copied().rfind(|t| *t <= turn);
    let to = earlier.ok_or_else(stale)?;
    // A second revert starts where the last one left the worktree. The next
    // completed turn supersedes both without rewriting history.
    let at = history.reverts.get(&latest).copied().unwrap_or(latest);
    let from = checkpoint(&root, &prefix, at)?;
    let tree = checkpoint(&root, &prefix, to)?;
    let current = Snapshot::capture(&root)?;
    current.protect(&root, &from, &tree)?;
    // Two-tree merge into the scratch index. Git carries unrelated edits forward
    // and checks for overlapping edits before writing.
    let mut restore = current.command(&root);
    restore.args(["read-tree", "-m", "-u", &from, &tree]);
    output(restore)?;
    let (cursor, target) = (revert_ref(session, latest), format!("{prefix}{to}"));
    query(&root, &["symbolic-ref", &cursor, &target])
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
    chats: tauri::State<'_, std::sync::Arc<crate::agent_host::Channels>>,
    folder: String,
    session_id: String,
    turn: u32,
    latest: u32,
) -> Result<(), String> {
    let chats = chats.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        // A turn that has just ended may still be being saved: `latest` is then out of date.
        chats.flush_checkpoints(&session_id);
        revert(Path::new(&folder), &session_id, turn, latest)
    })
    .await
    .map_err(|e| e.to_string())?
}
