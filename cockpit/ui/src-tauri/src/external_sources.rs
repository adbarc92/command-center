//! External sources: programs outside Vantage that tell it about their own sessions and work, each
//! through one JSON file, its feed (`docs/external-sources.md` is the contract for authors;
//! `docs/superpowers/specs/external-source-design.md` the design).
//!
//! A feed is third-party input, so this module does only three things with it, and nothing else:
//!
//! - **It reads a file the operator picked.** The picker runs here; the page never hands in a
//!   path. The sources live in `external-sources.json` beside `config.json`, written only by the
//!   commands below: the page owns `config.json` and saves its whole copy, so an entry kept there
//!   would be lost on its next save.
//! - **It never connects anywhere.** The path is walked with `reach` at every read; the feed itself
//!   must not be a link, and is opened without following one; where the open file really is is
//!   checked after opening on Windows, macOS and Linux. Nothing of a file that is not a feed is
//!   ever shown.
//! - **It never runs, writes or listens.** Items are bounded plain text and names; what the page
//!   does with them goes through paths the app already has.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};

use crate::reach;

pub const FILE_NAME: &str = "external-sources.json";
pub const CONTRACT: &str = "vantage.external-source";
/// The one version of the contract this build reads.
pub const VERSION: u64 = 1;
/// A larger feed is refused, not cut.
pub const MAX_FEED_BYTES: u64 = 1024 * 1024;
/// Items read from one feed; the rest are counted.
pub const MAX_ITEMS: usize = 500;
const ID_MAX: usize = 128;
const SOURCE_ID_MAX: usize = 64;
const SOURCE_NAME_MAX: usize = 60;
const LABEL_MAX: usize = 60;
const TITLE_MAX: usize = 120;
const DETAIL_MAX: usize = 200;
const STATUS_MAX: usize = 40;
const REPO_MAX: usize = 128;
const LINK_MAX: usize = 2048;
const FOLDER_MAX: usize = 32 * 1024;

/// One source the operator added.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SourceEntry {
    /// Made by the app; items are `ext:<key>`, so nothing depends on what the feed says it is.
    pub key: String,
    pub path: String,
    pub label: String,
    pub enabled: bool,
    /// Whether its `waiting` items may reach Waiting on you and the tray.
    pub attention: bool,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct SourcesFile {
    version: u32,
    sources: Vec<SourceEntry>,
    #[serde(flatten)]
    extra: Map<String, Value>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct SessionLink {
    pub source: String,
    pub id: String,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct GraphLink {
    pub repo: String,
    pub node: String,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FeedItem {
    pub id: String,
    /// `session` or `work`.
    pub kind: &'static str,
    pub title: String,
    /// As the feed says; the page knows `working`, `waiting`, `idle`, `done` and `failed`.
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// Untrusted, size-bounded feed metadata. The queue validates each field before staging.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval: Option<Value>,
    pub updated_at: String,
    pub updated_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<SessionLink>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub graph: Option<GraphLink>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Feed {
    pub source_id: String,
    pub source_name: String,
    pub updated_at: String,
    pub updated_ms: i64,
    pub items: Vec<FeedItem>,
    /// Items left out because a required field broke its rule, or their id came before.
    pub skipped: usize,
    /// Items past the first `MAX_ITEMS`.
    pub over_limit: usize,
}

/// Why a feed shows no items. Never carries anything of the file.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Problem {
    /// No file there (not written yet, or removed).
    Missing,
    /// It leads to another computer, or through a link that could not be read.
    Away,
    /// It could not be opened or read.
    Unreadable,
    TooLarge,
    /// Not a feed, or the feed itself is a link.
    NotAFeed,
    /// A version this build does not know.
    NewerVersion,
}

/// What a read of one enabled source found.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FeedRead {
    pub key: String,
    pub label: String,
    pub path: String,
    pub attention: bool,
    pub feed: Option<Feed>,
    pub problem: Option<Problem>,
}

// ── the feed's rules ─────────────────────────────────────────────────────────

fn plain(value: Option<&Value>, max: usize) -> Option<String> {
    let raw = value?.as_str()?;
    // Line and paragraph separators break a line as a newline does.
    let unseen = |c: char| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}');
    let text = raw.trim();
    let ok = !text.is_empty() && text.chars().count() <= max && !raw.chars().any(unseen);
    ok.then(|| text.to_owned())
}

fn id_of(value: Option<&Value>, max: usize, allowed: &dyn Fn(char) -> bool) -> Option<String> {
    let text = value?.as_str()?;
    let ok = !text.is_empty() && text.len() <= max && text.chars().all(allowed);
    ok.then(|| text.to_owned())
}

fn item_id_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '/' | '-')
}

fn source_id_char(c: char) -> bool {
    c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '-' | '_')
}

fn time_of(value: Option<&Value>) -> Option<(String, i64)> {
    let text = value?.as_str()?;
    let ms = crate::sessions::parse_iso8601_ms(text)?;
    (ms.abs() <= crate::sessions::DATE_MAX_MS).then(|| (text.trim().to_owned(), ms))
}

/// An absolute folder on this computer, by its name alone: nothing is read for it.
fn local_folder(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?;
    if text.is_empty() || text.len() > FOLDER_MAX || text.chars().any(char::is_control) {
        return None;
    }
    let path = Path::new(text);
    let absolute = path.is_absolute() || text.starts_with('/');
    let here = match reach::root_of(path) {
        reach::Root::Remote => false,
        reach::Root::Drive(d) => !reach::is_network_drive(d),
        // A Windows path without a drive (`\folder`), or `//host/share` on another system.
        reach::Root::Local => !cfg!(windows) || !text.starts_with(['/', '\\']),
    };
    let unc = text.starts_with("//") || text.starts_with("\\\\");
    (absolute && here && !unc).then(|| crate::sessions::normalise_dir(text))
}

fn web_link(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?;
    if text.len() > LINK_MAX || text.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let url = tauri::Url::parse(text).ok()?;
    let web =
        matches!(url.scheme(), "http" | "https") && url.host_str().is_some_and(|h| !h.is_empty());
    web.then(|| text.to_owned())
}

fn item_of(value: &Value) -> Option<FeedItem> {
    let o = value.as_object()?;
    let kind = match o.get("kind")?.as_str()? {
        "session" => "session",
        _ => "work",
    };
    let (updated_at, updated_ms) = time_of(o.get("updatedAt"))?;
    let session = o.get("session").and_then(Value::as_object).and_then(|s| {
        Some(SessionLink {
            source: id_of(s.get("source"), SOURCE_ID_MAX, &source_id_char)?,
            id: id_of(s.get("id"), ID_MAX, &item_id_char)?,
        })
    });
    let graph = o.get("graph").and_then(Value::as_object).and_then(|g| {
        Some(GraphLink {
            repo: plain(g.get("repo"), REPO_MAX)?,
            node: id_of(g.get("node"), ID_MAX, &item_id_char)?,
        })
    });
    Some(FeedItem {
        id: id_of(o.get("id"), ID_MAX, &item_id_char)?,
        kind,
        title: plain(o.get("title"), TITLE_MAX)?,
        status: plain(o.get("status"), STATUS_MAX)?,
        detail: plain(o.get("detail"), DETAIL_MAX),
        approval: o
            .get("approval")
            .filter(|value| value.is_object() && o["kind"] == "work" && o["status"] == "waiting")
            .cloned(),
        updated_at,
        updated_ms,
        project: local_folder(o.get("project")),
        session,
        graph,
        link: web_link(o.get("link")),
    })
}

/// A feed's bytes, read by the contract's rules: required fields that break a rule leave out the
/// item (or, at the top, the feed), optional ones are dropped, unknown fields are ignored.
pub fn parse_feed(bytes: &[u8]) -> Result<Feed, Problem> {
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    // Not `Value`'s own `Deserialize`: with the `raw_value` feature Tauri turns on, that parses a
    // `RawValue` string as more JSON with a fresh recursion limit (see `sessions::Content`).
    let root = serde_json::from_slice::<crate::sessions::Content>(bytes)
        .map_err(|_| Problem::NotAFeed)?
        .0;
    let o = root.as_object().ok_or(Problem::NotAFeed)?;
    if o.get("contract").and_then(Value::as_str) != Some(CONTRACT) {
        return Err(Problem::NotAFeed);
    }
    match o.get("version").and_then(Value::as_u64) {
        Some(VERSION) => {}
        Some(v) if v > VERSION => return Err(Problem::NewerVersion),
        _ => return Err(Problem::NotAFeed),
    }
    let source = o
        .get("source")
        .and_then(Value::as_object)
        .ok_or(Problem::NotAFeed)?;
    let source_id =
        id_of(source.get("id"), SOURCE_ID_MAX, &source_id_char).ok_or(Problem::NotAFeed)?;
    let source_name = plain(source.get("name"), SOURCE_NAME_MAX).ok_or(Problem::NotAFeed)?;
    let (updated_at, updated_ms) = time_of(o.get("updatedAt")).ok_or(Problem::NotAFeed)?;
    let all = o
        .get("items")
        .and_then(Value::as_array)
        .ok_or(Problem::NotAFeed)?;

    let mut items: Vec<FeedItem> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut skipped = 0;
    for value in all.iter().take(MAX_ITEMS) {
        match item_of(value) {
            Some(item) if seen.insert(item.id.clone()) => items.push(item),
            _ => skipped += 1,
        }
    }
    Ok(Feed {
        source_id,
        source_name,
        updated_at,
        updated_ms,
        items,
        skipped,
        over_limit: all.len().saturating_sub(MAX_ITEMS),
    })
}

// ── reading the file ─────────────────────────────────────────────────────────

/// Says whether reading `path` stays on this computer (`reach::walk` in the app).
pub type Reach<'a> = &'a dyn Fn(&Path) -> Result<(), reach::Away>;

fn stays_here(path: &Path) -> Result<(), reach::Away> {
    reach::walk(path, None, &reach::link_at, &reach::is_network_drive)
}

/// The feed's bytes. Walks the path first; opens the file itself, never a link in its place.
pub fn read_feed_bytes(path: &Path, reach: Reach) -> Result<Vec<u8>, Problem> {
    reach(path).map_err(|_| Problem::Away)?;
    let file = open_no_follow(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => Problem::Missing,
        _ => Problem::Unreadable,
    })?;
    let meta = file.metadata().map_err(|_| Problem::Unreadable)?;
    if is_link(&meta) || !meta.is_file() {
        return Err(Problem::NotAFeed);
    }
    if !opened_here(&file, path) {
        return Err(Problem::Away);
    }
    if meta.len() > MAX_FEED_BYTES {
        return Err(Problem::TooLarge);
    }
    let mut bytes = Vec::new();
    file.take(MAX_FEED_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Problem::Unreadable)?;
    if bytes.len() as u64 > MAX_FEED_BYTES {
        return Err(Problem::TooLarge);
    }
    Ok(bytes)
}

#[cfg(windows)]
pub(crate) fn open_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    // The default sharing lets the source rename a new feed over this one while it is open.
    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

#[cfg(unix)]
pub(crate) fn open_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    // Non-blocking, so a FIFO put in its place cannot hold the open (and the lock) forever; it is
    // then refused as not a file.
    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
}

#[cfg(not(any(windows, unix)))]
pub(crate) fn open_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    std::fs::File::open(path)
}

#[cfg(windows)]
pub(crate) fn is_link(meta: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    meta.file_type().is_symlink() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
pub(crate) fn is_link(meta: &std::fs::Metadata) -> bool {
    meta.file_type().is_symlink()
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const MACOS_MNT_LOCAL: u32 = 0x0000_1000;

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const LINUX_FUSE_SUPER_MAGIC: u64 = 0x6573_5546;

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn is_macos_local_flags(flags: u32) -> bool {
    flags & MACOS_MNT_LOCAL != 0
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn is_remote_linux_magic(f_type: u64) -> bool {
    // NFS, CIFS, SMB, SMB2, NCP, Coda, AFS (two magics), 9p (v9fs), Ceph.
    matches!(
        f_type,
        0x6969
            | 0xff53_4d42
            | 0x517b
            | 0xfe53_4d42
            | 0x564c
            | 0x7375_7245
            | 0x5346_414f
            | 0x6b41_4653
            | 0x0102_1997
            | 0x00c3_6400
    )
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn is_remote_mount_fstype(fstype: &str) -> bool {
    let lower = fstype.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "nfs"
            | "nfs4"
            | "cifs"
            | "smb"
            | "smb3"
            | "smbfs"
            | "ncpfs"
            | "coda"
            | "afs"
            | "9p"
            | "ceph"
            | "glusterfs"
            | "lustre"
            | "davfs"
            | "fuse.sshfs"
            | "fuse.gvfsd-fuse"
            | "fuse.kio-fuse"
            | "fuse.rclone"
            | "fuse.s3fs"
            | "fuse.gcsfuse"
            | "fuse.blobfuse"
            | "fuse.blobfuse2"
            | "fuse.davfs"
            | "fuse.davfs2"
            | "fuse.webdav"
            | "fuse.curlftpfs"
            | "fuse.smbnetfs"
            | "fuse.cifs"
            | "fuse.nfs"
            | "fuse.nfs4"
            | "fuse.glusterfs"
            | "fuse.ceph"
            | "fuse.goofys"
            | "fuse.ossfs"
            | "fuse.sftp"
            | "fuse.ftpfs"
            | "fuse.afpfs"
            | "fuse.dropbox"
            | "fuse.google-drive-ocamlfuse"
    )
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn linux_dev_major_minor(dev: u64) -> (u32, u32) {
    let major = ((dev & 0x0000_0000_000f_ff00) >> 8) | ((dev & 0xffff_f000_0000_0000) >> 32);
    let minor = (dev & 0x0000_0000_0000_00ff) | ((dev & 0x0000_0fff_fff0_0000) >> 12);
    (major as u32, minor as u32)
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn mountinfo_fstype(mountinfo: &str, major: u32, minor: u32) -> Option<&str> {
    let dev = format!("{major}:{minor}");
    for line in mountinfo.lines() {
        let Some(dev_col) = line.split(' ').nth(2) else {
            continue;
        };
        if dev_col != dev {
            continue;
        }
        let mut rest = line.split(' ').skip(6);
        if rest.any(|f| f == "-") {
            return rest.next();
        }
    }
    None
}

#[cfg_attr(not(any(target_os = "linux", target_os = "macos")), allow(dead_code))]
fn canonical_expected(expected: &Path) -> Option<PathBuf> {
    let name = expected.file_name()?;
    let parent = match expected.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };
    Some(std::fs::canonicalize(parent).ok()?.join(name))
}

#[cfg_attr(not(any(target_os = "linux", target_os = "macos")), allow(dead_code))]
fn same_opened_target(opened: &Path, expected_canonical: &Path) -> bool {
    if opened.as_os_str().is_empty()
        || !opened.has_root()
        || !expected_canonical.has_root()
        || opened.file_name().is_none()
    {
        return false;
    }
    reach::lexical(opened) == reach::lexical(expected_canonical)
}

/// Where the open file really is, by its handle or descriptor: on a local filesystem on this
/// computer and at the path we expected to open, not on a share or swapped target.
#[cfg(windows)]
pub(crate) fn opened_here(file: &std::fs::File, _expected: &Path) -> bool {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::GetFinalPathNameByHandleW;
    let mut buf = vec![0u16; 1024];
    for _ in 0..2 {
        // SAFETY: the handle is open for the call; `buf` holds `buf.len()` wide characters.
        let n = unsafe {
            GetFinalPathNameByHandleW(file.as_raw_handle(), buf.as_mut_ptr(), buf.len() as u32, 0)
        } as usize;
        if n == 0 {
            return false;
        }
        if n < buf.len() {
            let path = PathBuf::from(String::from_utf16_lossy(&buf[..n]));
            return match reach::root_of(&path) {
                reach::Root::Remote => false,
                reach::Root::Drive(d) => !reach::is_network_drive(d),
                reach::Root::Local => true,
            };
        }
        buf.resize(n + 1, 0);
    }
    false
}

#[cfg(target_os = "macos")]
pub(crate) fn opened_here(file: &std::fs::File, expected: &Path) -> bool {
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::AsRawFd;

    const _: () = assert!(MACOS_MNT_LOCAL == libc::MNT_LOCAL as u32);

    let fd = file.as_raw_fd();
    let mut st = std::mem::MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: `fd` is open for the call and `st` points to writable `statfs` storage.
    if unsafe { libc::fstatfs(fd, st.as_mut_ptr()) } != 0 {
        return false;
    }
    // SAFETY: `fstatfs` returned 0, so `st` is initialized.
    let st = unsafe { st.assume_init() };
    if !is_macos_local_flags(st.f_flags) {
        return false;
    }
    let mut buf = [0u8; libc::PATH_MAX as usize];
    // SAFETY: `fd` is open for the call and `buf` holds `PATH_MAX` (`MAXPATHLEN`) bytes.
    let rc = unsafe { libc::fcntl(fd, libc::F_GETPATH, buf.as_mut_ptr().cast::<libc::c_char>()) };
    if rc == -1 {
        return false;
    }
    let len = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    let opened = Path::new(OsStr::from_bytes(&buf[..len]));
    let Some(target) = canonical_expected(expected) else {
        return false;
    };
    same_opened_target(opened, &target)
}

#[cfg(target_os = "linux")]
pub(crate) fn opened_here(file: &std::fs::File, expected: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    use std::os::unix::io::AsRawFd;

    let fd = file.as_raw_fd();
    let mut st = std::mem::MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: `fd` is open for the call and `st` points to writable `statfs` storage.
    if unsafe { libc::fstatfs(fd, st.as_mut_ptr()) } != 0 {
        return false;
    }
    // SAFETY: `fstatfs` returned 0, so `st` is initialized.
    let st = unsafe { st.assume_init() };
    #[allow(clippy::unnecessary_cast)]
    let magic = u64::from(st.f_type as u32);
    if is_remote_linux_magic(magic) {
        return false;
    }
    if magic == LINUX_FUSE_SUPER_MAGIC {
        let Ok(meta) = file.metadata() else {
            return false;
        };
        let (major, minor) = linux_dev_major_minor(meta.dev());
        let Ok(mountinfo) = std::fs::read_to_string("/proc/self/mountinfo") else {
            return false;
        };
        let Some(fstype) = mountinfo_fstype(&mountinfo, major, minor) else {
            return false;
        };
        if is_remote_mount_fstype(fstype) {
            return false;
        }
    }
    let Ok(opened) = std::fs::read_link(format!("/proc/self/fd/{fd}")) else {
        return false;
    };
    let Some(target) = canonical_expected(expected) else {
        return false;
    };
    same_opened_target(&opened, &target)
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
pub(crate) fn opened_here(_: &std::fs::File, _: &Path) -> bool {
    true
}

// ── the operator's list ──────────────────────────────────────────────────────

pub fn load_entries(dir: &Path) -> Result<Vec<SourceEntry>, String> {
    let path = dir.join(FILE_NAME);
    match std::fs::read(&path) {
        Ok(bytes) => {
            let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
            serde_json::from_slice::<SourcesFile>(bytes)
                .map(|f| f.sources)
                .map_err(|e| format!("{} is not a list of sources: {e}", path.display()))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("cannot read {}: {e}", path.display())),
    }
}

/// Writes the list atomically, keeping fields of the file this build does not know.
pub fn save_entries(dir: &Path, sources: &[SourceEntry]) -> Result<(), String> {
    static NEXT_TEMP: AtomicU32 = AtomicU32::new(0);
    std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let path = dir.join(FILE_NAME);
    let extra = std::fs::read(&path)
        .ok()
        .and_then(|b| {
            let b = b.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&b);
            serde_json::from_slice::<SourcesFile>(b).ok()
        })
        .map(|f| f.extra)
        .unwrap_or_default();
    let file = SourcesFile {
        version: 1,
        sources: sources.to_vec(),
        extra,
    };
    let mut json = serde_json::to_vec_pretty(&file).map_err(|e| e.to_string())?;
    json.push(b'\n');
    let temp = dir.join(format!(
        "{FILE_NAME}.{}.{}.tmp",
        std::process::id(),
        NEXT_TEMP.fetch_add(1, Ordering::Relaxed)
    ));
    let written = (|| -> std::io::Result<()> {
        let mut f = std::fs::File::create(&temp)?;
        f.write_all(&json)?;
        f.sync_all()?;
        drop(f);
        crate::config::replace_file(&temp, &path)
    })();
    written.map_err(|e| {
        let _ = std::fs::remove_file(&temp);
        format!("cannot write {}: {e}", path.display())
    })
}

/// A path as folders are compared: slashes one way, and on Windows without case.
fn path_key(path: &str) -> String {
    let p = crate::sessions::normalise_dir(path);
    if cfg!(windows) {
        p.to_lowercase()
    } else {
        p
    }
}

fn new_key(taken: &[SourceEntry]) -> String {
    let base = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    (0u32..)
        .map(|n| format!("{:x}{n}", base))
        .find(|k| taken.iter().all(|e| &e.key != k))
        .expect("an unbounded range always yields a free key")
}

/// Adds the feed at `path` to the list in `dir`: walked, read once, a feed, and not already there.
/// Its label is the feed's own name, which the operator can change.
pub fn add_entry(dir: &Path, path: &str, reach: Reach) -> Result<SourceEntry, String> {
    let mut sources = load_entries(dir)?;
    let path = crate::sessions::normalise_dir(path);
    if sources.iter().any(|e| path_key(&e.path) == path_key(&path)) {
        return Err("That feed is already added.".into());
    }
    let feed = read_feed_bytes(Path::new(&path), reach).and_then(|b| parse_feed(&b));
    let label = match feed {
        Ok(feed) => feed.source_name,
        Err(Problem::NewerVersion) => file_stem(&path),
        Err(p) => return Err(problem_words(p).into()),
    };
    let entry = SourceEntry {
        key: new_key(&sources),
        path,
        label,
        enabled: true,
        attention: true,
    };
    sources.push(entry.clone());
    save_entries(dir, &sources)?;
    Ok(entry)
}

fn file_stem(path: &str) -> String {
    let stem = Path::new(path)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    plain(
        Some(&Value::String(stem.chars().take(LABEL_MAX).collect())),
        LABEL_MAX,
    )
    .unwrap_or_else(|| "Feed".into())
}

pub fn problem_words(p: Problem) -> &'static str {
    match p {
        Problem::Missing => "File not found.",
        Problem::Away => "The feed leads to another computer.",
        Problem::Unreadable => "The feed cannot be read.",
        Problem::TooLarge => "The feed is over 1 MiB.",
        Problem::NotAFeed => "Not a feed.",
        Problem::NewerVersion => "This source needs a newer Vantage.",
    }
}

pub fn set_entry(
    dir: &Path,
    key: &str,
    label: Option<String>,
    enabled: Option<bool>,
    attention: Option<bool>,
) -> Result<SourceEntry, String> {
    let mut sources = load_entries(dir)?;
    let entry = sources
        .iter_mut()
        .find(|e| e.key == key)
        .ok_or("No such source.")?;
    if let Some(label) = label {
        entry.label = plain(Some(&Value::String(label)), LABEL_MAX)
            .ok_or("A label is one line of up to 60 characters.")?;
    }
    if let Some(enabled) = enabled {
        entry.enabled = enabled;
    }
    if let Some(attention) = attention {
        entry.attention = attention;
    }
    let out = entry.clone();
    save_entries(dir, &sources)?;
    Ok(out)
}

pub fn remove_entry(dir: &Path, key: &str) -> Result<(), String> {
    let mut sources = load_entries(dir)?;
    sources.retain(|e| e.key != key);
    save_entries(dir, &sources)
}

/// Reads every enabled source in `dir`'s list, and only those. Parsing is skipped when a feed's
/// bytes are as they were: a same-size rewrite in the same second still counts as a change.
pub fn read_all(dir: &Path, cache: &FeedCache, reach: Reach) -> Result<Vec<FeedRead>, String> {
    let sources = load_entries(dir)?;
    let mut cache = cache.0.lock().unwrap();
    cache.retain(|key, _| sources.iter().any(|e| e.enabled && &e.key == key));
    Ok(sources
        .into_iter()
        .filter(|e| e.enabled)
        .map(|e| {
            let result = match read_feed_bytes(Path::new(&e.path), reach) {
                Err(p) => Err(p),
                Ok(bytes) => {
                    let digest: [u8; 32] = Sha256::digest(&bytes).into();
                    match cache.get(&e.key) {
                        Some((seen, parsed)) if *seen == digest => parsed.clone(),
                        _ => {
                            let parsed = parse_feed(&bytes);
                            cache.insert(e.key.clone(), (digest, parsed.clone()));
                            parsed
                        }
                    }
                }
            };
            let (feed, problem) = match result {
                Ok(feed) => (Some(feed), None),
                Err(p) => (None, Some(p)),
            };
            FeedRead {
                key: e.key,
                label: e.label,
                path: e.path,
                attention: e.attention,
                feed,
                problem,
            }
        })
        .collect())
}

/// A feed's last SHA-256 digest (32 bytes vs up to 1 MiB raw bytes), and what it parsed to.
type Parsed = ([u8; 32], Result<Feed, Problem>);

/// The last bytes read of each enabled feed, and what they parsed to.
#[derive(Default)]
pub struct FeedCache(Mutex<HashMap<String, Parsed>>);

/// Serialises changes to the list.
#[derive(Default)]
pub struct ExternalSources {
    lock: Mutex<()>,
    cache: FeedCache,
}

/// Read all enabled external sources from `dir` using the standard local reachability check.
pub fn read_all_default(dir: &Path, state: &ExternalSources) -> Result<Vec<FeedRead>, String> {
    let _held = state.lock.lock().unwrap();
    read_all(dir, &state.cache, &stays_here)
}

fn config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map_err(|e| format!("cannot resolve the config directory: {e}"))
}

// ── commands ─────────────────────────────────────────────────────────────────

/// `external_sources_list {} -> SourceEntry[]`
#[tauri::command]
pub async fn external_sources_list(
    app: AppHandle,
    state: tauri::State<'_, ExternalSources>,
) -> Result<Vec<SourceEntry>, String> {
    let _held = state.lock.lock().unwrap();
    load_entries(&config_dir(&app)?)
}

/// `external_source_add {} -> SourceEntry | null`: the operator picks the feed here; null when
/// they cancel.
#[tauri::command]
pub async fn external_source_add(
    window: tauri::Window,
    state: tauri::State<'_, ExternalSources>,
) -> Result<Option<SourceEntry>, String> {
    use tauri_plugin_dialog::DialogExt;
    let app = window.app_handle().clone();
    let picked = app
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("Choose a feed file")
        .add_filter("Feed", &["json"])
        .blocking_pick_file();
    let Some(path) = picked.and_then(|p| p.into_path().ok()) else {
        return Ok(None);
    };
    let _held = state.lock.lock().unwrap();
    add_entry(&config_dir(&app)?, &path.to_string_lossy(), &stays_here).map(Some)
}

/// `external_source_set { key, label?, enabled?, attention? } -> SourceEntry`
#[tauri::command]
pub async fn external_source_set(
    app: AppHandle,
    state: tauri::State<'_, ExternalSources>,
    key: String,
    label: Option<String>,
    enabled: Option<bool>,
    attention: Option<bool>,
) -> Result<SourceEntry, String> {
    let _held = state.lock.lock().unwrap();
    set_entry(&config_dir(&app)?, &key, label, enabled, attention)
}

/// `external_source_remove { key }`
#[tauri::command]
pub async fn external_source_remove(
    app: AppHandle,
    state: tauri::State<'_, ExternalSources>,
    key: String,
) -> Result<(), String> {
    let _held = state.lock.lock().unwrap();
    remove_entry(&config_dir(&app)?, &key)
}

/// `external_sources_read {} -> FeedRead[]`: the enabled sources' feeds, read now. Never writes one.
#[tauri::command]
pub async fn external_sources_read(
    app: AppHandle,
    state: tauri::State<'_, ExternalSources>,
) -> Result<Vec<FeedRead>, String> {
    let dir = config_dir(&app)?;
    let _held = state.lock.lock().unwrap();
    read_all(&dir, &state.cache, &stays_here)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    fn tmp() -> PathBuf {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let d = std::env::temp_dir().join(format!("cc-ext-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn here(_: &Path) -> Result<(), reach::Away> {
        Ok(())
    }

    fn item() -> Value {
        json!({
            "id": "run-17/O5a",
            "kind": "work",
            "title": "External-source contract: spec",
            "status": "waiting",
            "detail": "At gate: owner reads the spec",
            "updatedAt": "2026-12-06T21:03:12Z",
            "project": "E:/work/vantage",
            "session": { "source": "claude-code", "id": "1b9f0c2e-6a51-4d0e-9a4e-0d3c2f7e8a11" },
            "graph": { "repo": "vantage", "node": "O5a" },
            "link": "https://github.com/example/repo/pull/140"
        })
    }

    fn feed(items: Vec<Value>) -> Value {
        json!({
            "contract": CONTRACT,
            "version": 1,
            "source": { "id": "orchestrator", "name": "Orchestrator" },
            "updatedAt": "2026-12-06T21:04:00Z",
            "items": items
        })
    }

    fn parse(v: &Value) -> Result<Feed, Problem> {
        parse_feed(&serde_json::to_vec(v).unwrap())
    }

    fn with(change: impl FnOnce(&mut Map<String, Value>)) -> Value {
        let mut i = item();
        change(i.as_object_mut().unwrap());
        i
    }

    #[test]
    fn a_valid_feed_reads_every_field() {
        let f = parse(&feed(vec![item()])).unwrap();
        assert_eq!(
            (f.source_id.as_str(), f.source_name.as_str()),
            ("orchestrator", "Orchestrator")
        );
        assert_eq!(f.items.len(), 1);
        let i = &f.items[0];
        assert_eq!(i.status, "waiting");
        assert_eq!(i.updated_ms, 1_796_590_992_000);
        assert_eq!(i.detail.as_deref(), Some("At gate: owner reads the spec"));
        assert_eq!(i.session.as_ref().unwrap().source, "claude-code");
        assert_eq!(i.graph.as_ref().unwrap().node, "O5a");
        assert_eq!(
            i.link.as_deref(),
            Some("https://github.com/example/repo/pull/140")
        );
        if cfg!(windows) {
            assert_eq!(i.project.as_deref(), Some("E:/work/vantage"));
        }
    }

    #[test]
    fn approval_metadata_is_only_for_waiting_work() {
        let mut value = item();
        value["approval"] = json!({"childIds":["a","b"]});
        assert_eq!(
            item_of(&value).unwrap().approval.as_ref(),
            Some(&value["approval"])
        );
        value["kind"] = json!("session");
        assert!(item_of(&value).unwrap().approval.is_none());
        value["kind"] = json!("work");
        value["status"] = json!("done");
        assert!(item_of(&value).unwrap().approval.is_none());
    }

    #[test]
    fn each_missing_required_field_skips_the_item() {
        for field in ["id", "kind", "title", "status", "updatedAt"] {
            let f = parse(&feed(vec![with(|o| drop(o.remove(field))), item()])).unwrap();
            assert_eq!((f.items.len(), f.skipped), (1, 1), "{field}");
        }
    }

    #[test]
    fn a_broken_optional_field_is_dropped_and_the_item_kept() {
        let f = parse(&feed(vec![with(|o| {
            o.insert("detail".into(), json!("two\nlines"));
            o.insert("link".into(), json!("file:///C:/Windows/System32/calc.exe"));
            o.insert("project".into(), json!("//server/share/x"));
            o.insert(
                "session".into(),
                json!({ "source": "claude-code", "id": "--dangerous flag" }),
            );
            o.insert("graph".into(), json!({ "repo": "vantage" }));
        })]))
        .unwrap();
        let i = &f.items[0];
        assert_eq!((&i.detail, &i.link, &i.project), (&None, &None, &None));
        assert_eq!((&i.session, &i.graph), (&None, &None));
    }

    #[test]
    fn network_folders_and_relative_ones_are_ignored() {
        for bad in [
            "\\\\server\\share",
            "//server/share",
            "relative/dir",
            "\\\\?\\UNC\\server\\share",
        ] {
            assert_eq!(local_folder(Some(&json!(bad))), None, "{bad}");
        }
    }

    #[test]
    fn unknown_fields_and_values_are_tolerated() {
        let f = parse(&feed(vec![with(|o| {
            o.insert("kind".into(), json!("fleet-unit"));
            o.insert("status".into(), json!("paused"));
            o.insert("cost".into(), json!(3));
        })]))
        .unwrap();
        assert_eq!(
            (f.items[0].kind, f.items[0].status.as_str()),
            ("work", "paused")
        );
    }

    #[test]
    fn a_version_this_build_does_not_know_is_not_guessed() {
        let mut v = feed(vec![item()]);
        v["version"] = json!(2);
        assert_eq!(parse(&v), Err(Problem::NewerVersion));
        v["version"] = json!("1");
        assert_eq!(parse(&v), Err(Problem::NotAFeed));
        v["version"] = json!(1);
        v["contract"] = json!("something-else");
        assert_eq!(parse(&v), Err(Problem::NotAFeed));
        assert_eq!(parse_feed(b"not json"), Err(Problem::NotAFeed));
    }

    #[test]
    fn only_the_first_500_items_are_read_and_repeated_ids_skipped() {
        let mut items: Vec<Value> = (0..502)
            .map(|n| with(|o| drop(o.insert("id".into(), json!(format!("i{n}"))))))
            .collect();
        items[1] = item();
        items[2] = item();
        let f = parse(&feed(items)).unwrap();
        assert_eq!((f.items.len(), f.skipped, f.over_limit), (499, 1, 2));
    }

    #[test]
    fn bad_ids_control_characters_and_bad_times_skip_the_item() {
        let bad = [
            with(|o| drop(o.insert("id".into(), json!("has space")))),
            with(|o| drop(o.insert("id".into(), json!("x".repeat(129))))),
            with(|o| drop(o.insert("title".into(), json!("bell\u{7}")))),
            with(|o| drop(o.insert("title".into(), json!("x".repeat(121))))),
            with(|o| drop(o.insert("updatedAt".into(), json!("yesterday")))),
            with(|o| drop(o.insert("updatedAt".into(), json!("2026-13-01T00:00:00Z")))),
        ];
        let f = parse(&feed(bad.to_vec())).unwrap();
        assert_eq!((f.items.len(), f.skipped), (0, 6));
        // A time ahead of now is kept: the page sorts it as now.
        let f = parse(&feed(vec![with(|o| {
            drop(o.insert("updatedAt".into(), json!("2099-01-01T00:00:00Z")))
        })]))
        .unwrap();
        assert_eq!(f.items.len(), 1);
    }

    #[test]
    fn json_inside_a_string_is_never_parsed() {
        // `Value`'s own `Deserialize`, with the `raw_value` feature Tauri turns on, would read the
        // string as JSON again, with a fresh recursion limit: deep nesting there could overflow
        // the stack. Here it stays a string, so this is not a feed.
        let inner = serde_json::to_string(&feed(vec![item()])).unwrap();
        let smuggled = format!(
            r#"{{"$serde_json::private::RawValue":{}}}"#,
            serde_json::to_string(&inner).unwrap()
        );
        assert_eq!(parse_feed(smuggled.as_bytes()), Err(Problem::NotAFeed));
        let deep = format!("{}{}", "[".repeat(100_000), "]".repeat(100_000));
        let deep = format!(
            r#"{{"$serde_json::private::RawValue":{}}}"#,
            serde_json::to_string(&deep).unwrap()
        );
        assert_eq!(parse_feed(deep.as_bytes()), Err(Problem::NotAFeed));
    }

    #[test]
    fn line_breaks_at_the_ends_are_refused_not_trimmed() {
        for bad in ["\ntitle", "title\n", "a\u{2028}b"] {
            let f = parse(&feed(vec![with(|o| {
                drop(o.insert("title".into(), json!(bad)))
            })]))
            .unwrap();
            assert_eq!(f.skipped, 1, "{bad:?}");
        }
    }

    #[test]
    fn a_feed_over_1_mib_is_refused_not_cut() {
        let dir = tmp();
        let path = dir.join("feed.json");
        fs::write(&path, vec![b' '; MAX_FEED_BYTES as usize + 1]).unwrap();
        assert_eq!(read_feed_bytes(&path, &here), Err(Problem::TooLarge));
    }

    #[test]
    fn a_feed_that_leads_to_another_computer_is_refused() {
        let dir = tmp();
        let path = dir.join("feed.json");
        fs::write(&path, serde_json::to_vec(&feed(vec![])).unwrap()).unwrap();
        let away = |_: &Path| Err(reach::Away::Remote);
        assert_eq!(read_feed_bytes(&path, &away), Err(Problem::Away));
        // And through the real walk, a path on a share.
        assert_eq!(
            read_feed_bytes(Path::new("//server/share/feed.json"), &stays_here),
            if cfg!(windows) {
                Err(Problem::Away)
            } else {
                Err(Problem::Missing)
            }
        );
    }

    #[test]
    fn a_feed_replaced_by_a_link_is_refused() {
        let dir = tmp();
        let other = dir.join("secret.txt");
        fs::write(&other, b"{\"contract\":\"vantage.external-source\"}").unwrap();
        let path = dir.join("feed.json");
        #[cfg(windows)]
        let made = std::os::windows::fs::symlink_file(&other, &path);
        #[cfg(unix)]
        let made = std::os::unix::fs::symlink(&other, &path);
        if made.is_err() {
            return; // Creating links needs a privilege this account may not have.
        }
        // The walk would refuse a link that leads away; one that stays here is refused at open.
        assert!(matches!(
            read_feed_bytes(&path, &here),
            Err(Problem::NotAFeed | Problem::Unreadable)
        ));
    }

    #[test]
    fn a_missing_feed_says_so() {
        let dir = tmp();
        assert_eq!(
            read_feed_bytes(&dir.join("none.json"), &here),
            Err(Problem::Missing)
        );
    }

    #[test]
    fn the_list_round_trips_and_keeps_unknown_fields() {
        let dir = tmp();
        fs::write(
            dir.join(FILE_NAME),
            r#"{"version":1,"sources":[],"later":true}"#,
        )
        .unwrap();
        let feed_path = dir.join("feed.json");
        fs::write(&feed_path, serde_json::to_vec(&feed(vec![item()])).unwrap()).unwrap();
        let added = add_entry(&dir, &feed_path.to_string_lossy(), &here).unwrap();
        assert_eq!(
            (added.label.as_str(), added.enabled, added.attention),
            ("Orchestrator", true, true)
        );
        assert_eq!(load_entries(&dir).unwrap(), vec![added.clone()]);
        let text = fs::read_to_string(dir.join(FILE_NAME)).unwrap();
        assert!(text.contains("\"later\": true"));
        // The same file again, written another way, is refused.
        let again = feed_path.to_string_lossy().replace('\\', "/");
        assert!(add_entry(&dir, &again, &here).is_err());
        let set = set_entry(
            &dir,
            &added.key,
            Some("Runs".into()),
            Some(false),
            Some(false),
        )
        .unwrap();
        assert_eq!(
            (set.label.as_str(), set.enabled, set.attention),
            ("Runs", false, false)
        );
        assert!(set_entry(&dir, &added.key, Some("two\nlines".into()), None, None).is_err());
        remove_entry(&dir, &added.key).unwrap();
        assert!(load_entries(&dir).unwrap().is_empty());
    }

    #[test]
    fn a_file_that_is_not_a_feed_is_not_added_and_not_echoed() {
        let dir = tmp();
        let path = dir.join("secret.json");
        fs::write(&path, br#"{"password":"hunter2"}"#).unwrap();
        let err = add_entry(&dir, &path.to_string_lossy(), &here).unwrap_err();
        assert!(!err.contains("hunter2"));
        assert!(load_entries(&dir).unwrap().is_empty());
    }

    #[test]
    fn read_all_reads_only_saved_enabled_sources_and_sees_a_same_size_rewrite() {
        let dir = tmp();
        let on = dir.join("on.json");
        let off = dir.join("off.json");
        let write = |p: &Path, status: &str| {
            let v = feed(vec![with(|o| {
                drop(o.insert("status".into(), json!(status)))
            })]);
            fs::write(p, serde_json::to_vec(&v).unwrap()).unwrap();
        };
        write(&on, "working");
        write(&off, "working");
        let a = add_entry(&dir, &on.to_string_lossy(), &here).unwrap();
        let b = add_entry(&dir, &off.to_string_lossy(), &here).unwrap();
        set_entry(&dir, &b.key, None, Some(false), None).unwrap();
        let cache = FeedCache::default();
        let reads = read_all(&dir, &cache, &here).unwrap();
        assert_eq!(reads.len(), 1);
        assert_eq!(reads[0].key, a.key);
        assert_eq!(reads[0].feed.as_ref().unwrap().items[0].status, "working");
        // `waiting` and `working` are the same length: the bytes, not the size or time, decide.
        let v = feed(vec![with(|o| {
            drop(o.insert("status".into(), json!("waiting")))
        })]);
        let bytes = serde_json::to_vec(&v).unwrap();
        assert_eq!(bytes.len(), fs::metadata(&on).unwrap().len() as usize);
        fs::write(&on, bytes).unwrap();
        let reads = read_all(&dir, &cache, &here).unwrap();
        assert_eq!(reads[0].feed.as_ref().unwrap().items[0].status, "waiting");
        // Gone: the problem, no items.
        fs::remove_file(&on).unwrap();
        let reads = read_all(&dir, &cache, &here).unwrap();
        assert_eq!(
            (reads[0].feed.is_none(), reads[0].problem),
            (true, Some(Problem::Missing))
        );
    }

    #[test]
    fn the_pages_config_save_leaves_the_sources_alone() {
        let dir = tmp();
        let feed_path = dir.join("feed.json");
        fs::write(&feed_path, serde_json::to_vec(&feed(vec![])).unwrap()).unwrap();
        add_entry(&dir, &feed_path.to_string_lossy(), &here).unwrap();
        let before = fs::read(dir.join(FILE_NAME)).unwrap();
        crate::config::save_to(&dir, &crate::config::AppConfig::default()).unwrap();
        assert_eq!(fs::read(dir.join(FILE_NAME)).unwrap(), before);
    }

    #[test]
    fn unix_locality_helpers_classify_flags_magics_mounts_and_paths() {
        assert!(is_macos_local_flags(MACOS_MNT_LOCAL));
        assert!(is_macos_local_flags(MACOS_MNT_LOCAL | 0x0000_0001));
        assert!(!is_macos_local_flags(0));
        assert!(!is_macos_local_flags(0x0000_0001));

        for remote in [
            0x6969,
            0xff53_4d42,
            0x517b,
            0xfe53_4d42,
            0x564c,
            0x7375_7245,
            0x5346_414f,
            0x6b41_4653,
            0x0102_1997,
            0x00c3_6400,
        ] {
            assert!(is_remote_linux_magic(remote), "{remote:#x}");
        }
        // Local filesystems (ext4, tmpfs, btrfs, xfs) and FUSE (handled via mountinfo).
        for local in [
            0xef53,
            0x0102_1994,
            0x9123_683e,
            0x5846_5342,
            LINUX_FUSE_SUPER_MAGIC,
        ] {
            assert!(!is_remote_linux_magic(local), "{local:#x}");
        }

        for remote_fs in [
            "nfs",
            "nfs4",
            "cifs",
            "fuse.sshfs",
            "fuse.gvfsd-fuse",
            "fuse.kio-fuse",
            "fuse.rclone",
            "fuse.s3fs",
            "FUSE.SSHFS",
        ] {
            assert!(is_remote_mount_fstype(remote_fs), "{remote_fs}");
        }
        for local_fs in [
            "ext4",
            "tmpfs",
            "btrfs",
            "fuse",
            "fuseblk",
            "fuse.encfs",
            "fuse.overlayfs",
        ] {
            assert!(!is_remote_mount_fstype(local_fs), "{local_fs}");
        }

        assert_eq!(linux_dev_major_minor((8 << 8) | 1), (8, 1));
        assert_eq!(linux_dev_major_minor(42), (0, 42));
        assert_eq!(
            linux_dev_major_minor((259 << 8) | 0x2c | (0x100 << 12)),
            (259, 300)
        );

        let mountinfo = "\
22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw
36 22 0:42 / /mnt/remote rw,nosuid,nodev shared:21 - fuse.sshfs user@host:/path rw
37 22 0:43 / /mnt/local rw - fuse.encfs /var/enc rw
";
        assert_eq!(mountinfo_fstype(mountinfo, 8, 1), Some("ext4"));
        assert_eq!(mountinfo_fstype(mountinfo, 0, 42), Some("fuse.sshfs"));
        assert_eq!(mountinfo_fstype(mountinfo, 0, 43), Some("fuse.encfs"));
        assert_eq!(mountinfo_fstype(mountinfo, 0, 99), None);

        assert!(same_opened_target(
            Path::new("/private/var/folders/a/feed.json"),
            Path::new("/private/var/folders/a/feed.json"),
        ));
        assert!(same_opened_target(
            Path::new("/tmp/a/../b/feed.json"),
            Path::new("/tmp/b/feed.json"),
        ));
        assert!(!same_opened_target(
            Path::new("/etc/passwd"),
            Path::new("/tmp/b/feed.json"),
        ));
        assert!(!same_opened_target(
            Path::new("/tmp/b/feed.json (deleted)"),
            Path::new("/tmp/b/feed.json"),
        ));
        assert!(!same_opened_target(
            Path::new("relative/feed.json"),
            Path::new("relative/feed.json"),
        ));
        assert!(!same_opened_target(
            Path::new(""),
            Path::new("/tmp/feed.json")
        ));
        assert!(!same_opened_target(Path::new("/"), Path::new("/")));
    }

    #[cfg(unix)]
    #[test]
    fn unix_opened_here_accepts_local_file_and_rejects_mismatched_path() {
        let dir = tmp();
        let real_dir = dir.join("real");
        fs::create_dir_all(&real_dir).unwrap();
        let feed_path = real_dir.join("feed.json");
        fs::write(&feed_path, serde_json::to_vec(&feed(vec![])).unwrap()).unwrap();
        let file = open_no_follow(&feed_path).unwrap();
        assert!(opened_here(&file, &feed_path));
        assert!(!opened_here(&file, &real_dir.join("other.json")));

        // A symlinked parent directory (like macOS `/var` -> `/private/var`) still matches.
        let alias_dir = dir.join("alias");
        if std::os::unix::fs::symlink(&real_dir, &alias_dir).is_ok() {
            let via_alias = alias_dir.join("feed.json");
            let file_via_alias = open_no_follow(&via_alias).unwrap();
            assert!(opened_here(&file_via_alias, &via_alias));
        }
    }
}
