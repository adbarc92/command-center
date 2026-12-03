//! Whether reading a path could connect to another computer.
//!
//! Windows connects to a share as soon as a path on it is read, and hands it the operator's
//! credentials. A path can lead to one without saying so: a mapped network drive, or a link or
//! junction anywhere along it. Paths that come from somewhere untrusted (a model's output, a file
//! in a repository) are walked here first, one folder at a time, reading each link instead of
//! going through it, and refused when one leads away.

use std::path::{Component, Path, PathBuf, Prefix};

/// Where a path starts.
pub enum Root {
    /// A drive letter, upper case.
    Drive(char),
    /// Somewhere on this machine without a drive letter.
    Local,
    /// A share on another machine, or a device.
    Remote,
}

pub fn root_of(path: &Path) -> Root {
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
pub fn lexical(path: &Path) -> PathBuf {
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

/// Why a path was refused.
#[derive(Debug, PartialEq, Eq)]
pub enum Away {
    /// It is, or a link leads, on another computer.
    Remote,
    /// It is, or a link leads, on this drive letter, which is a network drive.
    NetworkDrive(char),
    /// It goes through more than `MAX_LINKS` links, or round in a circle.
    TooManyLinks,
    /// A link on it could not be read.
    Unreadable,
}

/// How many links one path may go through.
pub const MAX_LINKS: usize = 32;

/// The drive or share a path starts with, in lower case. None without one.
fn prefix_of(path: &Path) -> Option<String> {
    match path.components().next() {
        Some(Component::Prefix(p)) => Some(p.as_os_str().to_string_lossy().to_lowercase()),
        _ => None,
    }
}

/// Walks `path` one folder at a time, following each link and junction by reading it, never by
/// going through it, and refuses the path when one of them leads to another computer or a network
/// drive. `canonicalize` would follow them itself, and connect. A path on the same drive or share
/// as `home` is not refused for where it starts: the operator chose a folder there. `link_of` says
/// where a link leads (None for anything that is not a link); `network_drive` whether a drive
/// letter is a mapped share.
pub fn walk(
    path: &Path,
    home: Option<&Path>,
    link_of: &dyn Fn(&Path) -> std::io::Result<Option<PathBuf>>,
    network_drive: &dyn Fn(char) -> bool,
) -> Result<(), Away> {
    let home = home.and_then(prefix_of);
    let mut path = lexical(path);
    for _ in 0..=MAX_LINKS {
        if home.is_none() || prefix_of(&path) != home {
            match root_of(&path) {
                Root::Remote => return Err(Away::Remote),
                Root::Drive(d) if network_drive(d) => return Err(Away::NetworkDrive(d)),
                _ => {}
            }
        }
        let parts: Vec<Component> = path.components().collect();
        let mut walked = PathBuf::new();
        let mut next = None;
        for (i, part) in parts.iter().enumerate() {
            walked.push(part);
            if !matches!(part, Component::Normal(_)) {
                continue;
            }
            let Some(target) = link_of(&walked).map_err(|_| Away::Unreadable)? else {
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
    Err(Away::TooManyLinks)
}

/// Where the link or junction at `path` leads, read from the link itself. None for anything else.
pub fn link_at(path: &Path) -> std::io::Result<Option<PathBuf>> {
    match std::fs::symlink_metadata(path) {
        // On Windows, a junction is a link here too.
        Ok(meta) if meta.file_type().is_symlink() => std::fs::read_link(path).map(Some),
        _ => Ok(None),
    }
}

/// Whether a drive letter is a share on another computer, mapped to a letter.
#[cfg(windows)]
pub fn is_network_drive(drive: char) -> bool {
    use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
    const DRIVE_REMOTE: u32 = 4;
    let root: Vec<u16> = format!("{drive}:\\").encode_utf16().chain([0]).collect();
    // SAFETY: `root` is a NUL-terminated wide string that outlives the call.
    unsafe { GetDriveTypeW(root.as_ptr()) == DRIVE_REMOTE }
}

#[cfg(not(windows))]
pub fn is_network_drive(_: char) -> bool {
    false
}

/// Whether `path` can be read without reaching a computer other than this one, or the one the
/// operator's folder `home` is on.
pub fn stays_here(home: &Path, path: &Path) -> bool {
    walk(path, Some(home), &link_at, &is_network_drive).is_ok()
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    /// A made-up disk: `links` are the links in it, and `Z:` is a network drive.
    fn walk_from(home: Option<&str>, path: &str, links: &[(&str, &str)]) -> Result<(), Away> {
        let links: Vec<(PathBuf, PathBuf)> = links
            .iter()
            .map(|(at, to)| (PathBuf::from(at), PathBuf::from(to)))
            .collect();
        walk(
            Path::new(path),
            home.map(Path::new),
            &|p: &Path| {
                Ok(links
                    .iter()
                    .find(|(at, _)| at == p)
                    .map(|(_, to)| to.clone()))
            },
            &|drive: char| drive == 'Z',
        )
    }

    #[test]
    fn the_operators_own_share_or_drive_is_fine_and_no_other() {
        let home = Some(r"\\nas\work\proj");
        assert_eq!(walk_from(home, r"\\nas\work\proj\.git\HEAD", &[]), Ok(()));
        assert_eq!(walk_from(home, r"\\NAS\Work\other\.git", &[]), Ok(()));
        assert_eq!(walk_from(home, r"C:\x", &[]), Ok(()));
        assert_eq!(walk_from(home, r"\\attacker\s\x", &[]), Err(Away::Remote));
        assert_eq!(
            walk_from(
                home,
                r"\\nas\work\proj\docs\handoffs",
                &[(r"\\nas\work\proj\docs", r"\\attacker\s")]
            ),
            Err(Away::Remote)
        );
        let home = Some(r"Z:\proj");
        assert_eq!(walk_from(home, r"Z:\proj\.git\HEAD", &[]), Ok(()));
        assert_eq!(walk_from(home, r"z:\.git", &[]), Ok(()));
        assert_eq!(
            walk_from(Some(r"C:\proj"), r"Z:\x", &[]),
            Err(Away::NetworkDrive('Z'))
        );
        assert_eq!(walk_from(None, r"Z:\x", &[]), Err(Away::NetworkDrive('Z')));
    }

    #[test]
    fn a_share_is_refused_before_anything_is_read() {
        let home = Path::new(r"C:\proj");
        assert!(!stays_here(
            home,
            Path::new(r"\\attacker.invalid\share\x\HEAD")
        ));
    }
}
