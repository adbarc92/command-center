//! Local project folder discovery for New session (N1).
//!
//! Scans configured local roots to a small bounded depth so New session can offer folders where
//! no session has run yet. Network shares, mapped network drives, symlinks and build/dependency
//! directories are never entered.

use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};

/// Default directory depth scanned below each root (1 = direct children, 2 = grandchildren).
pub const DEFAULT_MAX_DEPTH: usize = 2;
/// Default cap on discovered folders returned in one scan.
pub const DEFAULT_MAX_RESULTS: usize = 200;
/// Maximum number of roots accepted from a single command invocation.
const MAX_ROOTS: usize = 32;

const SKIP_DIRS: &[&str] = &[
    "node_modules",
    "target",
    "dist",
    "build",
    "venv",
    ".venv",
    "__pycache__",
];

const PROJECT_MARKERS: &[&str] = &[
    ".git",
    "package.json",
    "Cargo.toml",
    "pyproject.toml",
    "go.mod",
];

/// Whether `path` stays on this machine (never a UNC share, mapped network drive, or link leading
/// away). Checked before touching the directory on disk.
pub fn is_local_path(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    if raw.is_empty() || raw.starts_with(r"\\") || raw.starts_with("//") {
        return false;
    }
    crate::reach::walk(
        path,
        None,
        &crate::reach::link_at,
        &crate::reach::is_network_drive,
    )
    .is_ok()
}

fn should_skip_dir_name(name: &str) -> bool {
    if name.is_empty() || name.starts_with('.') {
        return true;
    }
    if cfg!(windows) {
        SKIP_DIRS.iter().any(|skip| name.eq_ignore_ascii_case(skip))
    } else {
        SKIP_DIRS.contains(&name)
    }
}

fn has_git_marker(dir: &Path) -> bool {
    std::fs::symlink_metadata(dir.join(".git")).is_ok()
}

fn is_project_dir(dir: &Path) -> bool {
    PROJECT_MARKERS
        .iter()
        .any(|marker| std::fs::symlink_metadata(dir.join(marker)).is_ok())
}

fn normalize_path(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    if raw.len() <= 1 || (raw.len() == 3 && raw.as_bytes()[1] == b':' && raw.ends_with('/')) {
        raw
    } else {
        raw.trim_end_matches('/').to_owned()
    }
}

fn dedup_key(normalized: &str) -> String {
    if cfg!(windows) {
        normalized.to_ascii_lowercase()
    } else {
        normalized.to_owned()
    }
}

/// Scans `roots` up to `max_depth` levels deep, returning at most `max_results` forward-slash
/// normalized, sorted local project folder paths.
///
/// Direct children of each root (`depth == 1`) and deeper directories containing a project marker
/// (`.git`, `package.json`, `Cargo.toml`, `pyproject.toml`, `go.mod`) are included. Hidden
/// directories, dependency/build outputs, symlinks/junctions and non-local paths are skipped.
pub fn discover_local_folders(
    roots: &[PathBuf],
    max_depth: usize,
    max_results: usize,
) -> Vec<String> {
    if max_depth == 0 || max_results == 0 {
        return Vec::new();
    }

    let mut queue: VecDeque<(PathBuf, usize)> = VecDeque::new();
    let mut visited_dirs: HashSet<String> = HashSet::new();
    let mut seen_results: HashSet<String> = HashSet::new();
    let mut results: Vec<String> = Vec::new();

    for root in roots {
        if !is_local_path(root) {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(root) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        let key = dedup_key(&normalize_path(root));
        if visited_dirs.insert(key) {
            queue.push_back((root.clone(), 0));
        }
    }

    while let Some((dir, depth)) = queue.pop_front() {
        if depth >= max_depth || results.len() >= max_results {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut children: Vec<(String, PathBuf)> = entries
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().to_str()?.to_owned();
                Some((name, entry.path()))
            })
            .collect();
        children.sort_by(|a, b| a.0.cmp(&b.0));

        let next_depth = depth + 1;
        for (name, child) in children {
            if results.len() >= max_results {
                break;
            }
            if should_skip_dir_name(&name) {
                continue;
            }
            let Ok(meta) = std::fs::symlink_metadata(&child) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_dir() {
                continue;
            }

            let normalized = normalize_path(&child);
            let key = dedup_key(&normalized);
            let has_git = has_git_marker(&child);
            let recognized = next_depth == 1 || has_git || is_project_dir(&child);
            if recognized && seen_results.insert(key.clone()) {
                results.push(normalized);
            }

            if next_depth < max_depth && !has_git && visited_dirs.insert(key) {
                queue.push_back((child, next_depth));
            }
        }
    }

    results.sort();
    results
}

/// `folders_discover { roots } -> string[]`
///
/// Discovers unseen local project folders beneath `roots`. Runs on the blocking pool so the
/// event loop never stalls on disk I/O.
#[tauri::command]
pub async fn folders_discover(roots: Vec<String>) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let paths: Vec<PathBuf> = roots
            .into_iter()
            .map(|r| r.trim().to_owned())
            .filter(|r| !r.is_empty())
            .take(MAX_ROOTS)
            .map(PathBuf::from)
            .collect();
        discover_local_folders(&paths, DEFAULT_MAX_DEPTH, DEFAULT_MAX_RESULTS)
    })
    .await
    .map_err(|e| format!("folder discovery failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_ID: AtomicU64 = AtomicU64::new(0);

    struct TempTree {
        root: PathBuf,
    }

    impl TempTree {
        fn new(label: &str) -> Self {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let root = std::env::temp_dir().join(format!(
                "vantage-folders-{label}-{}-{id}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(&root).unwrap();
            Self { root }
        }

        fn dir(&self, rel: &str) -> PathBuf {
            let p = self.root.join(rel);
            std::fs::create_dir_all(&p).unwrap();
            p
        }

        fn file(&self, rel: &str) {
            let p = self.root.join(rel);
            if let Some(parent) = p.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(p, "").unwrap();
        }

        fn norm(&self, rel: &str) -> String {
            normalize_path(&self.root.join(rel))
        }
    }

    impl Drop for TempTree {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn discovers_direct_children_and_nested_project_markers_within_depth() {
        let tree = TempTree::new("markers");
        // Depth 1: git repo (dir), worktree (.git file), plain direct child, container dir.
        tree.dir("alpha/.git");
        // Sub-crate inside a .git repo should not be split out separately.
        tree.file("alpha/subcrate/Cargo.toml");
        tree.file("beta-wt/.git");
        tree.dir("direct-child");
        // Depth 2 under non-git container: various project markers + a non-project dir.
        tree.dir("group/web-app");
        tree.file("group/web-app/package.json");
        tree.file("group/rust-cli/Cargo.toml");
        tree.file("group/py-tool/pyproject.toml");
        tree.file("group/go-svc/go.mod");
        tree.dir("group/git-repo/.git");
        tree.dir("group/plain-notes");
        // Depth 3: past max_depth = 2, even with a .git marker.
        tree.dir("group/plain-notes/too-deep/.git");

        let found = discover_local_folders(std::slice::from_ref(&tree.root), 2, 200);
        let mut expected = vec![
            tree.norm("alpha"),
            tree.norm("beta-wt"),
            tree.norm("direct-child"),
            tree.norm("group"),
            tree.norm("group/git-repo"),
            tree.norm("group/go-svc"),
            tree.norm("group/py-tool"),
            tree.norm("group/rust-cli"),
            tree.norm("group/web-app"),
        ];
        expected.sort();

        assert_eq!(found, expected);
        assert!(found.iter().all(|p| !p.contains('\\')));
    }

    #[test]
    fn skips_hidden_and_build_or_dependency_directories() {
        let tree = TempTree::new("skips");
        tree.dir(".hidden-repo/.git");
        tree.dir(".cache/nested/.git");
        tree.file("node_modules/pkg/package.json");
        tree.file("target/debug/Cargo.toml");
        tree.file("dist/bundle/package.json");
        tree.file("build/out/Cargo.toml");
        tree.file("venv/lib/pyproject.toml");
        tree.file(".venv/lib/pyproject.toml");
        tree.file("__pycache__/mod/pyproject.toml");
        tree.dir("group/node_modules/pkg");
        tree.file("group/node_modules/pkg/package.json");
        tree.file("group/real-app/package.json");

        let found = discover_local_folders(std::slice::from_ref(&tree.root), 2, 200);
        let mut expected = vec![tree.norm("group"), tree.norm("group/real-app")];
        expected.sort();
        assert_eq!(found, expected);
    }

    #[test]
    fn respects_max_depth_max_results_and_is_deterministic() {
        let tree = TempTree::new("bounds");
        for name in ["zeta", "alpha", "mu", "beta", "gamma"] {
            tree.dir(&format!("{name}/.git"));
        }
        tree.file("container/nested/Cargo.toml");

        assert!(discover_local_folders(std::slice::from_ref(&tree.root), 0, 200).is_empty());
        assert!(discover_local_folders(std::slice::from_ref(&tree.root), 2, 0).is_empty());

        // Depth 1 only: container is included as direct child, container/nested is not.
        let depth1 = discover_local_folders(std::slice::from_ref(&tree.root), 1, 200);
        assert!(depth1.contains(&tree.norm("container")));
        assert!(!depth1.contains(&tree.norm("container/nested")));

        // Max results caps output deterministically in alphabetical order.
        let capped_a = discover_local_folders(std::slice::from_ref(&tree.root), 2, 3);
        let capped_b = discover_local_folders(std::slice::from_ref(&tree.root), 2, 3);
        assert_eq!(capped_a.len(), 3);
        assert_eq!(capped_a, capped_b);
        assert_eq!(
            capped_a,
            vec![
                tree.norm("alpha"),
                tree.norm("beta"),
                tree.norm("container"),
            ]
        );
    }

    #[test]
    fn rejects_network_shares_and_missing_roots() {
        assert!(!is_local_path(Path::new("")));
        assert!(!is_local_path(Path::new(r"\\attacker.invalid\share\proj")));
        assert!(!is_local_path(Path::new("//attacker.invalid/share/proj")));

        let found = discover_local_folders(
            &[
                PathBuf::from(r"\\attacker.invalid\share\proj"),
                PathBuf::from("//attacker.invalid/share/proj"),
                PathBuf::from("this-path-does-not-exist-vantage-test"),
            ],
            2,
            200,
        );
        assert!(found.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn skips_symlinked_directories() {
        use std::os::unix::fs::symlink;
        let tree = TempTree::new("symlink");
        let outside = TempTree::new("symlink-target");
        outside.dir("secret/.git");
        symlink(&outside.root, tree.root.join("linked")).unwrap();
        tree.dir("local-proj/.git");

        let found = discover_local_folders(std::slice::from_ref(&tree.root), 2, 200);
        assert_eq!(found, vec![tree.norm("local-proj")]);
    }
}
