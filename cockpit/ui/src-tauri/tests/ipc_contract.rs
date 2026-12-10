//! Contract guard (GAP-069): every Tauri command invoked by the frontend (`cockpit/ui/src/`)
//! must be registered in `tauri::generate_handler![...]` in `cockpit/ui/src-tauri/src/lib.rs`,
//! and every `#[tauri::command]` in `src-tauri/src/` must be registered so commands cannot
//! silently fail at runtime with "command not found".

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

#[test]
fn every_frontend_invoke_is_registered_in_generate_handler() {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let lib_rs = manifest_dir.join("src/lib.rs");
    let lib_text = fs::read_to_string(&lib_rs).expect("read src/lib.rs");
    let registered = extract_registered_handlers(&lib_text);
    assert!(
        registered.len() >= 25,
        "expected >= 25 registered handlers in lib.rs, found {}",
        registered.len()
    );

    let ui_src = manifest_dir.parent().expect("cockpit/ui").join("src");
    let invoked = collect_frontend_invokes(&ui_src);
    assert!(
        invoked.len() >= 25,
        "expected >= 25 invoked commands in cockpit/ui/src, found {}",
        invoked.len()
    );

    let missing: Vec<String> = invoked
        .iter()
        .filter(|(cmd, _)| !registered.contains(cmd.as_str()))
        .map(|(cmd, locs)| format!("  - `{cmd}` invoked at {}", locs.join(", ")))
        .collect();

    assert!(
        missing.is_empty(),
        "Frontend invokes Tauri commands that are NOT registered in generate_handler![] in src/lib.rs:\n{}",
        missing.join("\n")
    );
}

#[test]
fn every_tauri_command_attribute_is_registered_in_generate_handler() {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let src_dir = manifest_dir.join("src");
    let lib_text = fs::read_to_string(src_dir.join("lib.rs")).expect("read src/lib.rs");
    let registered = extract_registered_handlers(&lib_text);

    let mut rs_files = Vec::new();
    walk_ext(&src_dir, &["rs"], &mut rs_files);
    let mut unregistered = Vec::new();

    for path in rs_files {
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let lines: Vec<&str> = text.lines().collect();
        for (i, line) in lines.iter().enumerate() {
            if line.trim() != "#[tauri::command]" {
                continue;
            }
            let Some(sig) = lines.iter().skip(i + 1).find(|l| l.contains("fn ")) else {
                continue;
            };
            let Some(after) = sig.split("fn ").nth(1) else {
                continue;
            };
            let name: String = after
                .chars()
                .take_while(|c| c.is_alphanumeric() || *c == '_')
                .collect();
            if !name.is_empty() && !registered.contains(&name) {
                let rel = path
                    .strip_prefix(&src_dir)
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .replace('\\', "/");
                unregistered.push(format!("  - `{name}` ({rel}:{})", i + 1));
            }
        }
    }

    assert!(
        unregistered.is_empty(),
        "Found #[tauri::command] functions missing from generate_handler![] in src/lib.rs:\n{}",
        unregistered.join("\n")
    );
}

fn extract_registered_handlers(lib_text: &str) -> BTreeSet<String> {
    let start = lib_text
        .find("tauri::generate_handler![")
        .expect("tauri::generate_handler![ not found in lib.rs");
    let rest = &lib_text[start + "tauri::generate_handler![".len()..];
    let end = rest.find(']').expect("closing ] for generate_handler!");
    let block = &rest[..end];

    let mut out = BTreeSet::new();
    for raw_line in block.lines() {
        let code = raw_line.split("//").next().unwrap_or("");
        for item in code.split(',') {
            let trimmed = item.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Some(last) = trimmed.rsplit("::").next() {
                let clean = last.trim();
                if !clean.is_empty() {
                    out.insert(clean.to_owned());
                }
            }
        }
    }
    out
}

fn collect_frontend_invokes(ui_src: &Path) -> BTreeMap<String, Vec<String>> {
    let mut files = Vec::new();
    walk_ext(ui_src, &["ts", "svelte"], &mut files);
    files.sort();

    let mut found: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for path in files {
        let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
        if name.contains(".test.") || name.ends_with("testkit.ts") {
            continue;
        }
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let rel = path
            .strip_prefix(ui_src)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");

        for (idx, line) in text.lines().enumerate() {
            let mut slice = line;
            while let Some(pos) = slice.find("invoke") {
                let before_ok = pos == 0
                    || !slice[..pos]
                        .chars()
                        .next_back()
                        .is_some_and(|c| c.is_alphanumeric() || c == '_' || c == '.');
                slice = &slice[pos + "invoke".len()..];
                if !before_ok {
                    continue;
                }
                // Skip optional generic parameter `<...>` before `(`
                let mut rest = slice.trim_start();
                if rest.starts_with('<') {
                    let mut depth = 0i32;
                    let mut end_idx = None;
                    for (j, ch) in rest.char_indices() {
                        match ch {
                            '<' => depth += 1,
                            '>' => {
                                depth -= 1;
                                if depth == 0 {
                                    end_idx = Some(j + 1);
                                    break;
                                }
                            }
                            _ => {}
                        }
                    }
                    let Some(e) = end_idx else { continue };
                    rest = rest[e..].trim_start();
                }
                if !rest.starts_with('(') {
                    continue;
                }
                rest = rest[1..].trim_start();
                let quote = match rest.chars().next() {
                    Some('\'') => '\'',
                    Some('"') => '"',
                    _ => continue,
                };
                let after_q = &rest[1..];
                let Some(end_q) = after_q.find(quote) else {
                    continue;
                };
                let cmd = &after_q[..end_q];
                if cmd.is_empty() || cmd.starts_with("plugin:") {
                    continue;
                }
                found
                    .entry(cmd.to_owned())
                    .or_default()
                    .push(format!("{rel}:{}", idx + 1));
            }
        }
    }
    found
}

fn walk_ext(dir: &Path, exts: &[&str], out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            walk_ext(&path, exts, out);
        } else if path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| exts.contains(&e))
        {
            out.push(path);
        }
    }
}
