//! A repository's work graph, `docs/work-graph.json`, read for the graph pane (decision 0001).
//!
//! Read-only: nothing here writes the file. The view passes the folder of the session in front; the
//! file is looked for there and in each folder above it, up to and including the first one that is
//! a git worktree's root (it has a `.git`), so a session started in a subfolder finds its
//! repository's graph and a repository never shows the graph of a folder it sits in. A folder in
//! no worktree is looked in only itself.
//!
//! Like the handoff scan, each path is walked first (see `reach`), and one that leads to another
//! computer than the folder's own is not read.

use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

use crate::reach;

/// Where the file is, under a repository's root.
const GRAPH_FILE: &str = "docs/work-graph.json";
/// Larger files are not a work graph, or not one to show here.
pub const MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;
/// How far up from the folder the file is looked for.
const MAX_DEPTH: usize = 64;

/// Whether a path may be read: it stays on this computer, or on the one the folder is on.
type Reach<'a> = &'a dyn Fn(&Path) -> bool;

/// The file as it is on disk now.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkGraphFile {
    /// Where it was read from.
    pub path: String,
    pub text: String,
}

/// The work graph of the repository `folder` is in; None when there is none.
pub fn read_work_graph(folder: &Path) -> Result<Option<WorkGraphFile>, String> {
    read_with(folder, &|path| reach::stays_here(folder, path))
}

fn read_with(folder: &Path, ok: Reach) -> Result<Option<WorkGraphFile>, String> {
    let Some(path) = find(folder, ok) else {
        return Ok(None);
    };
    let meta = fs::metadata(&path).map_err(|e| e.to_string())?;
    if meta.len() > MAX_FILE_BYTES {
        return Err("the work graph is too large to show here".into());
    }
    let bytes = fs::read(&path).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&bytes);
    Ok(Some(WorkGraphFile {
        path: path.to_string_lossy().into_owned(),
        text: text.strip_prefix('\u{feff}').unwrap_or(&text).to_string(),
    }))
}

/// The first `docs/work-graph.json` from `folder` up to its worktree's root. Outside a worktree only
/// `folder` itself is looked in: the folders above it are only checked for a `.git`, never read.
fn find(folder: &Path, ok: Reach) -> Option<PathBuf> {
    let here = |dir: &Path| -> Result<Option<PathBuf>, ()> {
        let candidate = dir.join(GRAPH_FILE);
        if !ok(&candidate) {
            return Err(());
        }
        Ok(candidate.is_file().then_some(candidate))
    };
    if let Some(found) = here(folder).ok()? {
        return Some(found);
    }
    let root = worktree_root(folder, ok)?;
    for dir in folder
        .ancestors()
        .skip(1)
        .take_while(|d| d.starts_with(root))
    {
        if let Some(found) = here(dir).ok()? {
            return Some(found);
        }
    }
    None
}

/// The nearest folder at or above `folder` that is a git worktree's root (it has a `.git`).
fn worktree_root<'a>(folder: &'a Path, ok: Reach) -> Option<&'a Path> {
    for dir in folder.ancestors().take(MAX_DEPTH) {
        let dot_git = dir.join(".git");
        if !ok(&dot_git) {
            return None;
        }
        if dot_git.exists() {
            return Some(dir);
        }
    }
    None
}

/// `work_graph_read { folder } -> WorkGraphFile | null`.
#[tauri::command]
pub async fn work_graph_read(folder: String) -> Result<Option<WorkGraphFile>, String> {
    if folder.trim().is_empty() {
        return Ok(None);
    }
    tauri::async_runtime::spawn_blocking(move || read_work_graph(Path::new(&folder)))
        .await
        .map_err(|e| format!("work graph read failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn tmp() -> PathBuf {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let d = std::env::temp_dir().join(format!("cc-graph-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn write_graph(root: &Path, text: &str) -> PathBuf {
        let path = root.join(GRAPH_FILE);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, text).unwrap();
        path
    }

    fn read(folder: &Path) -> Option<WorkGraphFile> {
        read_with(folder, &|_| true).unwrap()
    }

    const ONE: &str = r#"{"nodes":[{"id":"A","kind":"task","status":"todo"}]}"#;
    const TWO: &str = r#"{"nodes":[{"id":"A","kind":"task","status":"done"}]}"#;

    #[test]
    fn reads_the_file_in_the_folder() {
        let root = tmp();
        let path = write_graph(&root, ONE);
        let file = read(&root).unwrap();
        assert_eq!(file.text, ONE);
        assert_eq!(PathBuf::from(file.path), path);
    }

    #[test]
    fn reads_a_changed_file_and_sees_the_change_leaving_the_file_as_it_was() {
        let root = tmp();
        let path = write_graph(&root, ONE);
        assert_eq!(read(&root).unwrap().text, ONE);
        fs::write(&path, TWO).unwrap();
        let before = fs::metadata(&path).unwrap().modified().unwrap();
        assert_eq!(read(&root).unwrap().text, TWO);
        assert_eq!(read(&root).unwrap().text, TWO);
        // Reading writes nothing.
        assert_eq!(fs::read_to_string(&path).unwrap(), TWO);
        assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), before);
    }

    #[test]
    fn a_subfolder_finds_its_repository_graph() {
        let root = tmp();
        fs::create_dir_all(root.join(".git")).unwrap();
        write_graph(&root, ONE);
        let sub = root.join("cockpit").join("ui");
        fs::create_dir_all(&sub).unwrap();
        assert_eq!(read(&sub).unwrap().text, ONE);
    }

    #[test]
    fn stops_at_the_repository_root() {
        let outer = tmp();
        write_graph(&outer, ONE);
        let repo = outer.join("repo");
        fs::create_dir_all(&repo).unwrap();
        // A worktree's `.git` is a file.
        fs::write(repo.join(".git"), "gitdir: elsewhere\n").unwrap();
        assert_eq!(read(&repo), None);
    }

    #[test]
    fn outside_a_repository_looks_only_in_the_folder() {
        let outer = tmp();
        write_graph(&outer, ONE);
        let plain = outer.join("notes").join("deep");
        fs::create_dir_all(&plain).unwrap();
        assert_eq!(read(&plain), None);
        write_graph(&plain, TWO);
        assert_eq!(read(&plain).unwrap().text, TWO);
    }

    #[test]
    fn looks_no_higher_than_the_repository_root() {
        let outer = tmp();
        write_graph(&outer, TWO);
        let repo = outer.join("repo");
        fs::create_dir_all(repo.join(".git")).unwrap();
        let sub = repo.join("a").join("b");
        fs::create_dir_all(&sub).unwrap();
        assert_eq!(read(&sub), None);
        write_graph(&repo.join("a"), ONE);
        assert_eq!(read(&sub).unwrap().text, ONE);
    }

    #[test]
    fn walking_up_never_looks_at_a_path_on_another_computer() {
        let root = tmp();
        fs::create_dir_all(root.join(".git")).unwrap();
        write_graph(&root, ONE);
        let sub = root.join("sub");
        fs::create_dir_all(&sub).unwrap();
        // The folder itself may be read; the repository root above it may not.
        let far = root.join(GRAPH_FILE);
        assert_eq!(read_with(&sub, &|p| p != far.as_path()).unwrap(), None);
    }

    #[test]
    fn a_dot_git_on_another_computer_is_not_looked_at() {
        let root = tmp();
        fs::create_dir_all(root.join(".git")).unwrap();
        write_graph(&root, ONE);
        let sub = root.join("sub");
        fs::create_dir_all(&sub).unwrap();
        let far = root.join(".git");
        assert_eq!(read_with(&sub, &|p| p != far.as_path()).unwrap(), None);
    }

    #[test]
    fn none_without_a_graph_or_a_folder() {
        let root = tmp();
        fs::create_dir_all(root.join(".git")).unwrap();
        assert_eq!(read(&root), None);
        assert_eq!(read(&root.join("missing")), None);
    }

    #[test]
    fn drops_a_byte_order_mark() {
        let root = tmp();
        write_graph(&root, &format!("\u{feff}{ONE}"));
        assert_eq!(read(&root).unwrap().text, ONE);
    }

    #[test]
    fn refuses_a_file_too_large_to_show() {
        let root = tmp();
        let path = write_graph(&root, "");
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(MAX_FILE_BYTES + 1)
            .unwrap();
        assert!(read_with(&root, &|_| true).is_err());
    }

    #[test]
    fn reads_nothing_that_leads_to_another_computer() {
        let root = tmp();
        write_graph(&root, ONE);
        assert_eq!(read_with(&root, &|_| false).unwrap(), None);
    }
}
