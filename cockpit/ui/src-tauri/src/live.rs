//! Which sessions are running right now, and whether one of our own terminals hosts them.
//!
//! Claude Code keeps one small JSON file per running process in `sessions/` beside its
//! `projects/`, named after the pid. The format is undocumented, so every field is optional and
//! whatever cannot be made sense of is as good as not there. Two things are not taken on trust:
//!
//! - **That the process is the one the file was written by.** A crash leaves the file behind and
//!   the system gives the pid out again, so a process that started later than the file says is
//!   somebody else ([`is_same_process`]).
//! - **What is in the file.** It is bounded in size, and the session id has to be one that could
//!   name a transcript: it reaches the agent CLI's command line when the session is resumed.
//!
//! The `*.key` files in the same directory are secrets. Only `<digits>.json` is ever opened.
//!
//! The processes come from an injected [`ProcessTable`], so the rules are tested without any.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use serde::Serialize;
use serde_json::Value;

use crate::agent_host::channels::{ChatStatus, ManagedChatLive};
use crate::agent_host::protocol::AdapterKind;
use crate::agent_host::Channels;
use crate::pty::Terminals;
use crate::sessions;

/// They are under a kilobyte.
const RECORD_MAX_BYTES: u64 = 64 * 1024;
/// Directory entries looked at, and records of running processes read.
const MAX_ENTRIES: usize = 8192;
const MAX_RECORDS: usize = 512;
/// How far up a process's ancestry is followed.
const MAX_ANCESTORS: usize = 64;
/// How far two clocks that describe one process start may disagree: Linux rounds the time of boot
/// to a second.
const CLOCK_TOLERANCE_MS: i64 = 2_000;
/// The bounds `sessions` puts on the same things in a transcript.
const ID_MAX_CHARS: usize = 128;
const DIR_MAX_BYTES: usize = 32 * 1024;
const LABEL_MAX_BYTES: usize = 256;
/// The largest timestamp a JavaScript `Date` can hold.
const DATE_MAX_MS: i64 = 8_640_000_000_000_000;

/// What Node calls this platform: a `pidDomain` begins with it.
const PLATFORM: &str = if cfg!(windows) {
    "win32"
} else if cfg!(target_os = "macos") {
    "darwin"
} else {
    "linux"
};
const PLATFORMS: &[&str] = &["win32", "linux", "darwin"];

// ---------------------------------------------------------------------------------------------
// Contract types
// ---------------------------------------------------------------------------------------------

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum LiveStatus {
    Busy,
    Idle,
    Waiting,
    Unknown,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LiveSession {
    pub session_id: String,
    pub status: LiveStatus,
    pub status_since_ms: Option<i64>,
    /// `""` when the record has none.
    pub cwd: String,
    pub entrypoint: Option<String>,
    /// The terminal of this app that the process runs in.
    pub pty_id: Option<String>,
    /// What of this app runs it: one of its terminals, or one of its chats.
    pub host_kind: Option<HostKind>,
    /// The chat channel of this app hosting it, when `host_kind` is `Some(HostKind::Chat)`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
    /// Session source (`"claude-code"`, `"antigravity"`, etc.) when reported by a managed channel.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum HostKind {
    Pty,
    Chat,
}

/// What of this app a process belongs to: a terminal, or a chat channel, by its id.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Host {
    Pty(String),
    Chat(String),
}

impl Host {
    fn kind(&self) -> HostKind {
        match self {
            Host::Pty(_) => HostKind::Pty,
            Host::Chat(_) => HostKind::Chat,
        }
    }
}

/// The processes this app hosts: its terminals' and its chats' `claude`s.
fn hosts(ptys: Vec<(u32, String)>, chats: Vec<(u32, String)>) -> Vec<(u32, Host)> {
    let ptys = ptys.into_iter().map(|(pid, id)| (pid, Host::Pty(id)));
    let chats = chats.into_iter().map(|(pid, id)| (pid, Host::Chat(id)));
    ptys.chain(chats).collect()
}

// ---------------------------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------------------------

/// When a process started.
#[derive(Clone, Copy, Debug)]
pub struct Started {
    /// Milliseconds since the epoch.
    pub ms: i64,
    /// The same in the units a record's `procStart` is in, and how many there are in a second.
    /// Both count from the same moment: 1601 on Windows, the machine's boot on Linux.
    pub ticks: Option<(u64, u64)>,
}

#[derive(Clone, Copy, Debug)]
pub struct Process {
    pub parent: u32,
    pub started: Option<Started>,
}

pub trait ProcessTable {
    /// `None` when no such process is running.
    fn get(&self, pid: u32) -> Option<Process>;
}

/// What of this app hosts `pid`: the terminal or chat whose process it is, or descends from.
fn hosting(
    pid: u32,
    process: Process,
    table: &dyn ProcessTable,
    hosted: &HashMap<u32, &Host>,
) -> Option<Host> {
    let (mut pid, mut process) = (pid, process);
    for _ in 0..MAX_ANCESTORS {
        if let Some(host) = hosted.get(&pid) {
            return Some((*host).clone());
        }
        if process.parent == 0 || process.parent == pid {
            return None;
        }
        let parent = table.get(process.parent)?;
        // Windows keeps naming a parent that is gone, whoever has its number by now.
        let older = parent.started?.ms <= process.started?.ms + CLOCK_TOLERANCE_MS;
        if !older {
            return None;
        }
        (pid, process) = (process.parent, parent);
    }
    None
}

// ---------------------------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------------------------

struct Record {
    session_id: String,
    cwd: String,
    entrypoint: Option<String>,
    status: LiveStatus,
    status_since_ms: Option<i64>,
    proc_start: Option<String>,
    /// The earliest moment at which its process is known to have been running…
    running_ms: i64,
    /// …and the latest thing known about it.
    updated_ms: i64,
}

/// The records in `dir` by pid: `<pid>.json` and nothing else.
fn record_files(dir: &Path) -> Vec<(u32, PathBuf)> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .take(MAX_ENTRIES)
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let digits = name.to_str()?.strip_suffix(".json")?;
            if !digits.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            Some((digits.parse().ok()?, entry.path()))
        })
        .collect()
}

fn read_record(pid: u32, path: &Path) -> Option<Record> {
    // Not through a link, and not from anything that blocks when it is opened.
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > RECORD_MAX_BYTES {
        return None;
    }
    let mut text = Vec::new();
    let file = std::fs::File::open(path).ok()?;
    file.take(RECORD_MAX_BYTES + 1)
        .read_to_end(&mut text)
        .ok()?;
    if text.len() as u64 > RECORD_MAX_BYTES {
        return None;
    }
    let json: Value = serde_json::from_slice(&text).ok()?;

    let string = |key: &str, max: usize| {
        let text = json.get(key)?.as_str()?;
        (!text.is_empty() && text.len() <= max).then(|| text.to_owned())
    };
    let ms = |key: &str| {
        let value = json.get(key)?;
        let ms = value.as_i64().or(value.as_f64().map(|ms| ms as i64))?;
        (1..=DATE_MAX_MS).contains(&ms).then_some(ms)
    };
    if json
        .get("pid")
        .is_some_and(|p| p.as_u64() != Some(pid.into()))
    {
        return None;
    }
    // Written on another system (a home directory shared with WSL, or over a network): its pids
    // are not ours.
    let elsewhere = string("pidDomain", LABEL_MAX_BYTES).is_some_and(|domain| {
        let platform = domain.split(':').next().unwrap_or_default();
        platform != PLATFORM && PLATFORMS.contains(&platform)
    });
    if elsewhere {
        return None;
    }

    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .and_then(|d| i64::try_from(d.as_millis()).ok())
        .unwrap_or(0);
    let (started_at, updated_at) = (ms("startedAt"), ms("updatedAt"));
    let status_since_ms = ms("statusUpdatedAt");
    Some(Record {
        session_id: string("sessionId", ID_MAX_CHARS).filter(|id| is_session_id(id))?,
        cwd: string("cwd", DIR_MAX_BYTES)
            .map(|cwd| sessions::normalise_dir(&cwd))
            .unwrap_or_default(),
        entrypoint: string("entrypoint", LABEL_MAX_BYTES),
        status: match json.get("status").and_then(Value::as_str) {
            Some("busy") => LiveStatus::Busy,
            Some("idle") => LiveStatus::Idle,
            Some("waiting") => LiveStatus::Waiting,
            _ => LiveStatus::Unknown,
        },
        status_since_ms,
        proc_start: string("procStart", LABEL_MAX_BYTES),
        running_ms: started_at.or(updated_at).unwrap_or(modified_ms),
        updated_ms: updated_at
            .max(status_since_ms)
            .or(started_at)
            .unwrap_or(modified_ms),
    })
}

/// The rule `sessions` has for a transcript's id (`sessions::is_session_id`).
fn is_session_id(id: &str) -> bool {
    id.len() <= ID_MAX_CHARS
        && id.starts_with(|c: char| c.is_ascii_alphanumeric())
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
}

/// Whether `process` is the one that wrote `record`, and not a later one with its number.
fn is_same_process(record: &Record, process: Process) -> bool {
    let Some(started) = process.started else {
        return false;
    };
    let same_start = (|| {
        let (ticks, per_second) = started.ticks?;
        let recorded: u64 = record.proc_start.as_deref()?.parse().ok()?;
        // Some versions on Windows count from the year 1 instead, in local time.
        if cfg!(windows) && recorded > 400_000_000_000_000_000 {
            return None;
        }
        let off_ms = u128::from(ticks.abs_diff(recorded)) * 1000 / u128::from(per_second.max(1));
        Some(off_ms <= CLOCK_TOLERANCE_MS as u128)
    })();
    // Without that: it must have been there when the record says its process was.
    same_start.unwrap_or(started.ms <= record.running_ms.saturating_add(CLOCK_TOLERANCE_MS))
}

/// The sessions of those `files` whose process is running, one entry per session.
fn live_sessions(
    files: &[(u32, PathBuf)],
    table: &dyn ProcessTable,
    hosted: &[(u32, Host)],
) -> Vec<LiveSession> {
    let hosted: HashMap<u32, &Host> = hosted.iter().map(|(pid, host)| (*pid, host)).collect();
    let mut found: HashMap<String, ((bool, i64), LiveSession)> = HashMap::new();
    let running = files
        .iter()
        .filter_map(|(pid, path)| Some((*pid, path, table.get(*pid)?)))
        .take(MAX_RECORDS);
    for (pid, path, process) in running {
        let Some(record) = read_record(pid, path) else {
            continue;
        };
        if !is_same_process(&record, process) {
            continue;
        }
        let host = hosting(pid, process, table, &hosted);
        // Resumed in a second place: ours is the one to show, else the one that did something last.
        let rank = (host.is_some(), record.updated_ms);
        if found
            .get(&record.session_id)
            .is_some_and(|(other, _)| *other >= rank)
        {
            continue;
        }
        let host_kind = host.as_ref().map(Host::kind);
        let (pty_id, channel_id) = match host {
            Some(Host::Pty(id)) => (Some(id), None),
            Some(Host::Chat(id)) => (None, Some(id)),
            None => (None, None),
        };
        let session = LiveSession {
            session_id: record.session_id.clone(),
            status: record.status,
            status_since_ms: record.status_since_ms,
            cwd: record.cwd,
            entrypoint: record.entrypoint,
            host_kind,
            pty_id,
            channel_id,
            source: None,
        };
        found.insert(record.session_id, (rank, session));
    }
    let mut sessions: Vec<LiveSession> = found.into_values().map(|(_, s)| s).collect();
    sessions.sort_by(|a, b| a.session_id.cmp(&b.session_id));
    sessions
}

fn chat_to_live_status(status: ChatStatus) -> LiveStatus {
    match status {
        ChatStatus::Running => LiveStatus::Busy,
        ChatStatus::Waiting => LiveStatus::Waiting,
        ChatStatus::Idle => LiveStatus::Idle,
    }
}

/// Merge active managed chat channels (including ACP/Antigravity/Neon channels that do not write
/// `~/.claude/sessions/<pid>.json`) into the discovered live sessions list.
fn merge_managed_chats(
    mut sessions: Vec<LiveSession>,
    managed: &[ManagedChatLive],
) -> Vec<LiveSession> {
    if managed.is_empty() {
        return sessions;
    }
    for chat in managed {
        let status = chat_to_live_status(chat.status);
        if let Some(existing) = sessions
            .iter_mut()
            .find(|s| s.session_id == chat.session_id)
        {
            existing.host_kind = Some(HostKind::Chat);
            existing.pty_id = None;
            existing.channel_id = Some(chat.channel_id.clone());
            existing.source = Some(chat.source.clone());
            existing.status = status;
            if existing.status_since_ms.is_none() {
                existing.status_since_ms = chat.status_since_ms;
            }
            if existing.cwd.is_empty() {
                existing.cwd.clone_from(&chat.cwd);
            }
        } else {
            sessions.push(LiveSession {
                session_id: chat.session_id.clone(),
                status,
                status_since_ms: chat.status_since_ms,
                cwd: chat.cwd.clone(),
                entrypoint: Some(match chat.adapter {
                    AdapterKind::Claude => "vantage-chat".to_owned(),
                    AdapterKind::Acp => "vantage-acp".to_owned(),
                    AdapterKind::LocalNative => "vantage-local".to_owned(),
                }),
                pty_id: None,
                host_kind: Some(HostKind::Chat),
                channel_id: Some(chat.channel_id.clone()),
                source: Some(chat.source.clone()),
            });
        }
    }
    sessions.sort_by(|a, b| a.session_id.cmp(&b.session_id));
    sessions
}

/// [`live_sessions`] of the directory `dir` and the processes of this machine.
fn scan(dir: &Path, hosted: &[(u32, Host)]) -> Vec<LiveSession> {
    let files = record_files(dir);
    if files.is_empty() {
        return Vec::new();
    }
    live_sessions(&files, &system::Processes::now(), hosted)
}

/// `sessions_live {} -> LiveSession[]`
///
/// It reads files and asks about processes, so it runs on the blocking pool. No live information
/// is never an error; only a read that did not finish is.
#[tauri::command]
pub async fn sessions_live(
    host: tauri::State<'_, Arc<Terminals>>,
    chats: tauri::State<'_, Arc<Channels>>,
) -> Result<Vec<LiveSession>, String> {
    let host = Arc::clone(host.inner());
    let chats = Arc::clone(chats.inner());
    let sessions = tauri::async_runtime::spawn_blocking(move || {
        let dir = sessions::default_claude_projects_dir().with_file_name("sessions");
        let disk = scan(&dir, &hosts(host.live_pids(), chats.live_pids()));
        merge_managed_chats(disk, &chats.live_sessions())
    })
    .await;
    // An empty answer would mean no agent is running, so a failed read must not look like one.
    sessions.map_err(|e| format!("could not read the running sessions: {e}"))
}

// ---------------------------------------------------------------------------------------------
// The machine's processes
// ---------------------------------------------------------------------------------------------

#[cfg(windows)]
mod system {
    use std::collections::HashMap;

    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    use super::{Process, ProcessTable, Started};

    /// `FILETIME`s are counted in these, from 1601.
    const PER_SECOND: u64 = 10_000_000;
    const EPOCH_MS: i64 = 11_644_473_600_000;

    /// Every process's parent, as of when this was made.
    pub struct Processes {
        parents: HashMap<u32, u32>,
    }

    impl Processes {
        pub fn now() -> Self {
            let mut parents = HashMap::new();
            // SAFETY: the snapshot is checked before it is used and closed once; `entry` is plain
            // data whose size is set as the calls require.
            unsafe {
                let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
                if snapshot != INVALID_HANDLE_VALUE {
                    let mut entry: PROCESSENTRY32W = std::mem::zeroed();
                    entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
                    let mut more = Process32FirstW(snapshot, &mut entry);
                    while more != 0 {
                        parents.insert(entry.th32ProcessID, entry.th32ParentProcessID);
                        more = Process32NextW(snapshot, &mut entry);
                    }
                    CloseHandle(snapshot);
                }
            }
            Self { parents }
        }
    }

    impl ProcessTable for Processes {
        fn get(&self, pid: u32) -> Option<Process> {
            Some(Process {
                parent: *self.parents.get(&pid)?,
                started: started(pid),
            })
        }
    }

    fn started(pid: u32) -> Option<Started> {
        let zero = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
        // SAFETY: the handle is checked before it is used and closed once; the out-pointers are
        // to locals that outlive the call.
        let known = unsafe {
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if process.is_null() {
                return None;
            }
            let known = GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user);
            CloseHandle(process);
            known
        };
        let ticks = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
        (known != 0 && ticks != 0).then(|| Started {
            ms: (ticks / (PER_SECOND / 1000)) as i64 - EPOCH_MS,
            ticks: Some((ticks, PER_SECOND)),
        })
    }
}

#[cfg(target_os = "linux")]
mod system {
    use super::{Process, ProcessTable, Started};

    pub struct Processes {
        /// When the machine was booted, in seconds since the epoch.
        boot: Option<u64>,
        /// The clock ticks process starts are counted in, per second.
        per_second: u64,
    }

    impl Processes {
        pub fn now() -> Self {
            let stat = std::fs::read_to_string("/proc/stat").unwrap_or_default();
            // SAFETY: takes a plain integer and has no memory-safety preconditions.
            let per_second = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
            Self {
                boot: stat
                    .lines()
                    .find_map(|line| line.strip_prefix("btime ")?.trim().parse().ok()),
                per_second: u64::try_from(per_second).unwrap_or(0).max(1),
            }
        }
    }

    impl ProcessTable for Processes {
        fn get(&self, pid: u32) -> Option<Process> {
            let stat = std::fs::read(format!("/proc/{pid}/stat")).ok()?;
            let (parent, ticks) = parse_stat(&String::from_utf8_lossy(&stat))?;
            let started = self.boot.map(|boot| Started {
                ms: (boot * 1000 + ticks.saturating_mul(1000) / self.per_second) as i64,
                ticks: Some((ticks, self.per_second)),
            });
            Some(Process { parent, started })
        }
    }

    /// The parent and the start, in ticks since boot, from `/proc/<pid>/stat`; `None` for a process
    /// that is over and only waits to be reaped. The second field is the program's name in
    /// parentheses, and may have anything in it, `)` too.
    pub(super) fn parse_stat(stat: &str) -> Option<(u32, u64)> {
        let mut fields = stat[stat.rfind(')')? + 1..].split_ascii_whitespace();
        let state = fields.next()?;
        let parent = fields.next()?.parse().ok()?;
        let started = fields.nth(17)?.parse().ok()?;
        (!matches!(state, "Z" | "X" | "x")).then_some((parent, started))
    }
}

#[cfg(target_os = "macos")]
mod system {
    use super::{Process, ProcessTable, Started};

    pub struct Processes;

    impl Processes {
        pub fn now() -> Self {
            Self
        }
    }

    impl ProcessTable for Processes {
        fn get(&self, pid: u32) -> Option<Process> {
            let pid = libc::c_int::try_from(pid).ok()?;
            let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
            // SAFETY: `info` is plain data, and the kernel writes at most `size` bytes to it.
            let info = unsafe {
                let mut info: libc::proc_bsdinfo = std::mem::zeroed();
                let wrote = libc::proc_pidinfo(
                    pid,
                    libc::PROC_PIDTBSDINFO,
                    0,
                    std::ptr::addr_of_mut!(info).cast(),
                    size,
                );
                (wrote == size).then_some(info)?
            };
            let started = Started {
                ms: (info.pbi_start_tvsec * 1000 + info.pbi_start_tvusec / 1000) as i64,
                // `procStart` is a date in words there.
                ticks: None,
            };
            (info.pbi_status != libc::SZOMB).then_some(Process {
                parent: info.pbi_ppid,
                started: Some(started),
            })
        }
    }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
mod system {
    pub struct Processes;

    impl Processes {
        pub fn now() -> Self {
            Self
        }
    }

    impl super::ProcessTable for Processes {
        fn get(&self, _pid: u32) -> Option<super::Process> {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pty::{PtyEvents, PtyHost, PtySpawnRequest};
    use serde_json::json;
    use std::cell::RefCell;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::time::{Duration, Instant, SystemTime};

    const T0: i64 = 1_795_996_704_315;
    const HZ: u64 = 100;

    /// pid → (parent, start in ms since the epoch).
    #[derive(Default)]
    struct Table {
        processes: HashMap<u32, (u32, i64)>,
        /// What was asked about, so that a test can say how much.
        asked: RefCell<Vec<u32>>,
    }

    impl Table {
        fn new(processes: &[(u32, u32, i64)]) -> Self {
            Self {
                processes: processes.iter().map(|p| (p.0, (p.1, p.2))).collect(),
                asked: RefCell::default(),
            }
        }
    }

    fn ticks(ms: i64) -> u64 {
        (ms - T0 + 1_000_000_000).max(0) as u64 * HZ / 1000
    }

    impl ProcessTable for Table {
        fn get(&self, pid: u32) -> Option<Process> {
            self.asked.borrow_mut().push(pid);
            let (parent, ms) = *self.processes.get(&pid)?;
            let started = (ms != 0).then_some(Started {
                ms,
                ticks: Some((ticks(ms), HZ)),
            });
            Some(Process { parent, started })
        }
    }

    fn tmp_dir(tag: &str) -> PathBuf {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("cc live {tag} {}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn record(dir: &Path, pid: u32, fields: Value) {
        let text = serde_json::to_vec(&fields).unwrap();
        std::fs::write(dir.join(format!("{pid}.json")), text).unwrap();
    }

    fn full(pid: u32, id: &str) -> Value {
        json!({
            "pid": pid, "sessionId": id, "cwd": "d:\\work\\a b", "startedAt": T0,
            "procStart": ticks(T0 - 4000).to_string(), "kind": "interactive",
            "entrypoint": "claude-vscode", "status": "busy", "updatedAt": T0 + 9000,
            "statusUpdatedAt": T0 + 8000, "pidDomain": format!("{PLATFORM}:somewhere"),
            "messagingSocketPath": "/never/used", "version": "9.9.9",
        })
    }

    /// `full`, with these fields set, or removed when `null`.
    fn with(pid: u32, id: &str, changes: Value) -> Value {
        let mut record = full(pid, id);
        let fields = record.as_object_mut().unwrap();
        for (key, value) in changes.as_object().unwrap() {
            if value.is_null() {
                fields.remove(key);
            } else {
                fields.insert(key.clone(), value.clone());
            }
        }
        record
    }

    fn pty(id: &str) -> Host {
        Host::Pty(id.to_owned())
    }

    fn ids(dir: &Path, table: &Table) -> Vec<String> {
        let live = live_sessions(&record_files(dir), table, &[]);
        live.into_iter().map(|s| s.session_id).collect()
    }

    #[test]
    fn a_record_of_a_running_process_becomes_the_contract_shape() {
        let dir = tmp_dir("shape");
        record(&dir, 100, full(100, "aaaa-1"));
        let table = Table::new(&[(100, 1, T0 - 4000)]);
        let live = live_sessions(&record_files(&dir), &table, &[(100, pty("p1"))]);
        assert_eq!(
            serde_json::to_value(live).unwrap(),
            json!([{
                "sessionId": "aaaa-1", "status": "busy", "statusSinceMs": T0 + 8000,
                "cwd": "D:/work/a b", "entrypoint": "claude-vscode", "ptyId": "p1",
                "hostKind": "pty",
            }])
        );

        // Nothing but the session id is needed.
        record(&dir, 100, json!({ "sessionId": "aaaa-1" }));
        let live = live_sessions(&record_files(&dir), &table, &[]);
        assert_eq!(
            serde_json::to_value(live).unwrap(),
            json!([{
                "sessionId": "aaaa-1", "status": "unknown", "statusSinceMs": null,
                "cwd": "", "entrypoint": null, "ptyId": null, "hostKind": null,
            }])
        );
    }

    #[test]
    fn only_a_status_the_contract_has_is_passed_on() {
        let dir = tmp_dir("status");
        let table = Table::new(&[(100, 1, T0)]);
        for (status, expected) in [
            (json!("busy"), LiveStatus::Busy),
            (json!("idle"), LiveStatus::Idle),
            (json!("waiting"), LiveStatus::Waiting),
            (json!("shell"), LiveStatus::Unknown),
            (json!("BUSY"), LiveStatus::Unknown),
            (json!(7), LiveStatus::Unknown),
        ] {
            record(&dir, 100, json!({ "sessionId": "a", "status": status }));
            let live = live_sessions(&record_files(&dir), &table, &[]);
            assert_eq!(live[0].status, expected, "{status}");
        }
        for since in [json!("1795996704315"), json!(-5), json!(0), json!(9e300)] {
            record(
                &dir,
                100,
                json!({ "sessionId": "a", "statusUpdatedAt": since }),
            );
            let live = live_sessions(&record_files(&dir), &table, &[]);
            assert_eq!(live[0].status_since_ms, None, "{since}");
        }
    }

    #[test]
    fn a_process_that_is_gone_or_is_another_by_now_is_not_live() {
        let dir = tmp_dir("reuse");
        record(&dir, 100, full(100, "a"));
        assert_eq!(ids(&dir, &Table::new(&[(100, 1, T0 - 4000)])), ["a"]);
        assert!(ids(&dir, &Table::default()).is_empty(), "gone");

        // `procStart` decides where it is understood, with room for granularity…
        assert_eq!(ids(&dir, &Table::new(&[(100, 1, T0 - 3000)])), ["a"]);
        assert!(ids(&dir, &Table::new(&[(100, 1, T0 - 60_000)])).is_empty());
        assert!(ids(&dir, &Table::new(&[(100, 1, T0 + 60_000)])).is_empty());
        // …and cannot be decided without knowing when the process started.
        assert!(ids(&dir, &Table::new(&[(100, 1, 0)])).is_empty());

        // Otherwise the process must be as old as the record: from `startedAt`, else `updatedAt`,
        // else the file itself.
        for proc_start in [json!(null), json!("Sun Nov 29 21:00:00 2026"), json!(12)] {
            record(
                &dir,
                100,
                with(100, "a", json!({ "procStart": proc_start })),
            );
            assert_eq!(ids(&dir, &Table::new(&[(100, 1, T0 - 900_000)])), ["a"]);
            assert_eq!(ids(&dir, &Table::new(&[(100, 1, T0 + 1500)])), ["a"]);
            assert!(ids(&dir, &Table::new(&[(100, 1, T0 + 3000)])).is_empty());
        }
        record(
            &dir,
            100,
            with(100, "a", json!({ "procStart": null, "startedAt": null })),
        );
        assert_eq!(ids(&dir, &Table::new(&[(100, 1, T0 + 8000)])), ["a"]);
        assert!(ids(&dir, &Table::new(&[(100, 1, T0 + 12_000)])).is_empty());
        record(&dir, 100, json!({ "sessionId": "a" }));
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
        let now = now.as_millis() as i64;
        assert_eq!(ids(&dir, &Table::new(&[(100, 1, now - 60_000)])), ["a"]);
        assert!(ids(&dir, &Table::new(&[(100, 1, now + 60_000)])).is_empty());
    }

    #[test]
    fn a_record_of_another_system_or_another_process_is_not_ours() {
        let dir = tmp_dir("domain");
        let table = Table::new(&[(100, 1, T0 - 4000)]);
        for platform in PLATFORMS {
            let domain = format!("{platform}:host");
            record(&dir, 100, with(100, "a", json!({ "pidDomain": domain })));
            assert_eq!(ids(&dir, &table).len(), usize::from(*platform == PLATFORM));
        }
        record(&dir, 100, with(100, "a", json!({ "pidDomain": null })));
        assert_eq!(ids(&dir, &table), ["a"]);
        record(&dir, 100, full(101, "a"));
        assert!(ids(&dir, &table).is_empty());
    }

    /// The `*.key` files beside the records are secrets.
    #[test]
    fn nothing_but_a_record_is_opened() {
        let dir = tmp_dir("names");
        let text = serde_json::to_vec(&json!({ "sessionId": "a" })).unwrap();
        for name in [
            "100.key",
            "100.0123abcd.key",
            "100.json.key",
            "100.json.tmp",
            ".json",
            "x.json",
            "-100.json",
            "+100.json",
            "100 .json",
            "99999999999.json",
            "100.JSON",
        ] {
            std::fs::write(dir.join(name), &text).unwrap();
        }
        std::fs::create_dir(dir.join("101.json")).unwrap();
        std::fs::write(dir.join("102.json"), &text).unwrap();
        let mut listed: Vec<u32> = record_files(&dir).into_iter().map(|f| f.0).collect();
        listed.sort_unstable();
        assert_eq!(listed, [101, 102]);
        let table = Table::new(&[(100, 1, T0), (101, 1, T0), (102, 1, T0)]);
        assert_eq!(ids(&dir, &table), ["a"]);

        // A record of a process that is not there is not opened either.
        std::fs::write(dir.join("103.json"), b"not json").unwrap();
        assert_eq!(ids(&dir, &table), ["a"]);
        assert!(record_files(&dir.join("missing")).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_or_a_pipe_is_not_a_record() {
        let dir = tmp_dir("links");
        std::fs::write(dir.join("elsewhere"), br#"{ "sessionId": "a" }"#).unwrap();
        std::os::unix::fs::symlink(dir.join("elsewhere"), dir.join("100.json")).unwrap();
        let fifo = std::ffi::CString::new(dir.join("101.json").to_str().unwrap()).unwrap();
        // SAFETY: a NUL-terminated path and a mode.
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        assert_eq!(record_files(&dir).len(), 2);
        let table = Table::new(&[(100, 1, T0), (101, 1, T0)]);
        assert!(ids(&dir, &table).is_empty());
    }

    #[test]
    fn a_record_that_makes_no_sense_is_not_there() {
        let dir = tmp_dir("garbage");
        let table = Table::new(&[(100, 1, T0 - 4000)]);
        record(&dir, 100, full(100, "a"));
        assert_eq!(ids(&dir, &table), ["a"], "it is only the changes below");
        let long = "x".repeat(ID_MAX_CHARS + 1);
        for id in [
            json!("--dangerously-skip-permissions"),
            json!("-a"),
            json!("a b"),
            json!("a/b"),
            json!("..\\a"),
            json!("é"),
            json!(""),
            json!("a\n"),
            json!(5),
            json!(long),
            json!(null),
        ] {
            record(&dir, 100, with(100, "a", json!({ "sessionId": id })));
            assert!(ids(&dir, &table).is_empty(), "{id}");
        }
        for text in ["", "[]", "null", "{", r#"{"sessionId":"a""#, "\u{0}"] {
            std::fs::write(dir.join("100.json"), text).unwrap();
            assert!(ids(&dir, &table).is_empty(), "{text}");
        }
        let nested = "[".repeat(50_000);
        std::fs::write(dir.join("100.json"), nested).unwrap();
        assert!(ids(&dir, &table).is_empty());

        // Too big to be one.
        let padding = "x".repeat(RECORD_MAX_BYTES as usize);
        record(&dir, 100, json!({ "sessionId": "a", "padding": padding }));
        assert!(ids(&dir, &table).is_empty());

        // One field that makes no sense does not cost the others.
        let cwd = "x".repeat(DIR_MAX_BYTES + 1);
        let entrypoint = "x".repeat(LABEL_MAX_BYTES + 1);
        record(
            &dir,
            100,
            with(
                100,
                "a",
                json!({ "procStart": null, "cwd": cwd, "entrypoint": entrypoint }),
            ),
        );
        let live = live_sessions(&record_files(&dir), &table, &[]);
        assert_eq!(live[0].cwd, "");
        assert_eq!(live[0].entrypoint, None);
        assert_eq!(live[0].status, LiveStatus::Busy);
    }

    #[test]
    fn the_terminal_is_found_through_every_ancestor_that_is_really_one() {
        let dir = tmp_dir("ancestors");
        record(&dir, 104, full(104, "a"));
        let hosted = [(101, pty("p1")), (900, pty("p2"))];
        let pty = |processes: &[(u32, u32, i64)]| {
            let table = Table::new(processes);
            let live = live_sessions(&record_files(&dir), &table, &hosted);
            live[0].pty_id.clone()
        };
        let start = T0 - 4000;
        // Hosted shell 101 → 102 → 103 → the agent.
        let chain = [
            (104, 103, start),
            (103, 102, start - 10),
            (102, 101, start - 20),
            (101, 1, start - 9000),
            (1, 0, 1_000),
        ];
        assert_eq!(pty(&chain).as_deref(), Some("p1"));
        // The shell that started it all is not there any more.
        assert_eq!(pty(&chain[..2]), None);
        // Its number has been given to somebody else since, who happens to be hosted.
        let mut reused = chain;
        reused[3].2 = start + 60_000;
        assert_eq!(pty(&reused), None);
        // Another terminal, none, and a table that goes round in circles.
        assert_eq!(
            pty(&[(104, 900, start), (900, 1, start)]).as_deref(),
            Some("p2")
        );
        assert_eq!(pty(&[(104, 1, start), (1, 0, 1_000)]), None);
        assert_eq!(pty(&[(104, 105, start), (105, 104, start)]), None);
        assert_eq!(pty(&[(104, 104, start)]), None);
    }

    #[test]
    fn chat_pids_count_as_hosted_not_running_elsewhere() {
        let dir = tmp_dir("chat");
        let start = T0 - 4000;
        // A chat's `claude`, one in a terminal, and one in VS Code.
        record(&dir, 100, full(100, "chat"));
        record(&dir, 200, full(200, "terminal"));
        record(&dir, 300, full(300, "vscode"));
        let table = Table::new(&[
            (100, 50, start),
            (50, 1, start - 100),
            (200, 1, start),
            (300, 1, start),
            (1, 0, 1_000),
        ]);
        let hosted = hosts(vec![(200, "p1".into())], vec![(100, "chat-1".into())]);
        let live = live_sessions(&record_files(&dir), &table, &hosted);
        let seen: Vec<(&str, Option<&str>, Option<HostKind>)> = live
            .iter()
            .map(|s| (&*s.session_id, s.pty_id.as_deref(), s.host_kind))
            .collect();
        assert_eq!(
            seen,
            [
                ("chat", None, Some(HostKind::Chat)),
                ("terminal", Some("p1"), Some(HostKind::Pty)),
                ("vscode", None, None),
            ]
        );
        assert_eq!(
            serde_json::to_value(&live[0]).unwrap()["hostKind"],
            json!("chat")
        );
        assert_eq!(live[0].channel_id.as_deref(), Some("chat-1"));
        assert_eq!(
            serde_json::to_value(&live[0]).unwrap()["channelId"],
            json!("chat-1")
        );
        assert_eq!(live[1].channel_id, None);
        assert_eq!(live[2].channel_id, None);

        // Resumed in VS Code as well: the chat's is the one shown, however quiet it has been.
        record(
            &dir,
            300,
            with(300, "chat", json!({ "updatedAt": T0 + 60_000 })),
        );
        let live = live_sessions(&record_files(&dir), &table, &hosted);
        let chat = live.iter().find(|s| s.session_id == "chat").unwrap();
        assert_eq!(chat.host_kind, Some(HostKind::Chat));
    }

    #[test]
    fn a_session_running_twice_is_listed_once() {
        let dir = tmp_dir("twice");
        let start = T0 - 4000;
        record(&dir, 100, with(100, "a", json!({ "updatedAt": T0 + 1 })));
        record(
            &dir,
            101,
            with(
                101,
                "a",
                json!({ "updatedAt": T0 + 20_000, "entrypoint": "newest" }),
            ),
        );
        record(&dir, 102, with(102, "a", json!({ "updatedAt": T0 + 2 })));
        record(&dir, 103, full(103, "b"));
        let table = Table::new(&[
            (100, 1, start),
            (101, 1, start),
            (102, 1, start),
            (103, 1, start),
            (1, 0, 1_000),
        ]);
        let files = record_files(&dir);
        let live = live_sessions(&files, &table, &[]);
        assert_eq!(live.len(), 2);
        assert_eq!(live[0].session_id, "a");
        assert_eq!(live[0].entrypoint.as_deref(), Some("newest"));
        assert_eq!(live[1].session_id, "b");

        // A hosted one is the one to show, however long it has been quiet.
        let live = live_sessions(&files, &table, &[(102, pty("p1"))]);
        assert_eq!(live.len(), 2);
        assert_eq!(live[0].pty_id.as_deref(), Some("p1"));
        assert_ne!(live[0].entrypoint.as_deref(), Some("newest"));
    }

    /// It is asked for every few seconds.
    #[test]
    fn the_cost_is_bounded_by_the_records_of_running_processes() {
        let dir = tmp_dir("cost");
        for pid in 1000..1000 + MAX_RECORDS as u32 + 200 {
            record(&dir, pid, with(pid, &format!("s{pid}"), json!({})));
        }
        let start = T0 - 4000;
        let alive = Table::new(&[(1000, 1, start), (1001, 1, start), (1, 0, 1_000)]);
        assert_eq!(ids(&dir, &alive).len(), 2);
        // One look per file, and an ancestor or two.
        assert!(alive.asked.borrow().len() <= MAX_RECORDS + 200 + 4);

        let all: Vec<_> = (1000..1000 + MAX_RECORDS as u32 + 200)
            .map(|pid| (pid, 1, start))
            .collect();
        assert_eq!(ids(&dir, &Table::new(&all)).len(), MAX_RECORDS);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_kernel_s_process_line_is_parsed_whatever_the_program_is_called() {
        let line = |name: &str, state: &str| {
            format!("42 ({name}) {state} 7 42 42 0 -1 4194304 1 2 3 4 5 6 7 8 20 0 1 0 987654 1 2")
        };
        for name in ["claude", "a b", ") S 1 (", "x) Z 9 9"] {
            let parsed = system::parse_stat(&line(name, "S"));
            assert_eq!(parsed, Some((7, 987_654)), "{name}");
        }
        assert_eq!(system::parse_stat(&line("claude", "Z")), None);
        assert_eq!(system::parse_stat("42 (cut off) S 7"), None);
        assert_eq!(system::parse_stat(""), None);
    }

    struct Ignored;

    impl PtyEvents for Ignored {
        fn data(&self, _: &str, _: u64, _: &[u8]) {}
        fn exit(&self, _: &str, _: Option<i64>) {}
    }

    fn eventually<T>(what: &str, mut poll: impl FnMut() -> Option<T>) -> T {
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            if let Some(found) = poll() {
                return found;
            }
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// The real thing but for the agent: a shell in one of our terminals, a process it started,
    /// and the records such processes would have written.
    #[test]
    fn a_process_in_a_hosted_terminal_is_found_in_the_machine_s_process_table() {
        let dir = tmp_dir("real");
        let pid_file = dir.join("pid.txt");
        let (program, args) = if cfg!(windows) {
            let inner = "Set-Content pid.txt $PID; Start-Sleep -Seconds 600";
            let args = [
                "-NoProfile",
                "-Command",
                "cmd.exe /d /c powershell.exe -NoProfile -Command $env:CC_INNER",
            ];
            (("CC_INNER", inner), args.map(str::to_owned).to_vec())
        } else {
            let inner = "echo $$ > pid.txt; sleep 600; :";
            let args = ["-c", r#"sh -c "$CC_INNER"; :"#];
            (("CC_INNER", inner), args.map(str::to_owned).to_vec())
        };
        let host = PtyHost::default();
        let mut env = HashMap::from([(program.0.to_owned(), program.1.to_owned())]);
        if cfg!(unix) {
            env.insert("SHELL".to_owned(), "/bin/sh".to_owned());
        }
        host.spawn(
            PtySpawnRequest {
                pty_id: "p1".into(),
                cwd: dir.to_string_lossy().into_owned(),
                program: String::new(),
                args,
                env: Some(env),
                cols: 80.0,
                rows: 24.0,
                session_id: None,
                profile_id: None,
                title: None,
                resume: false,
                prompt: None,
            },
            Arc::new(Ignored),
        )
        .unwrap();
        let grandchild: u32 = eventually("the pid", || {
            let text = std::fs::read_to_string(&pid_file).ok()?;
            text.ends_with('\n').then(|| text.trim().parse().ok())?
        });
        let hosted = host.live_pids();
        assert_eq!(hosted.len(), 1);
        let shell = hosted[0].0;
        assert_ne!(shell, grandchild);
        let ours = std::process::id();

        let now = || {
            let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
            now.as_millis() as i64
        };
        for (pid, id) in [(shell, "shell"), (grandchild, "agent"), (ours, "elsewhere")] {
            record(
                &dir,
                pid,
                json!({ "pid": pid, "sessionId": id, "startedAt": now(), "status": "idle" }),
            );
        }
        let seen = |dir: &Path| -> Vec<(String, Option<String>)> {
            let live = scan(dir, &hosts(host.live_pids(), Vec::new()));
            live.into_iter().map(|s| (s.session_id, s.pty_id)).collect()
        };
        let p1 = Some("p1".to_owned());
        assert_eq!(
            seen(&dir),
            [
                ("agent".to_owned(), p1.clone()),
                ("elsewhere".to_owned(), None),
                ("shell".to_owned(), p1),
            ]
        );

        // The start the system knows is the one a record holds, where it holds one.
        let process = system::Processes::now().get(grandchild).unwrap();
        let started = process.started.unwrap();
        assert!((now() - started.ms).abs() < 120_000, "{started:?}");
        if let Some((ticks, per_second)) = started.ticks {
            for (off, expected) in [(0, true), (per_second, true), (per_second * 60, false)] {
                let proc_start = (ticks - off).to_string();
                record(
                    &dir,
                    grandchild,
                    json!({ "sessionId": "agent", "procStart": proc_start }),
                );
                assert_eq!(seen(&dir).iter().any(|s| s.0 == "agent"), expected);
            }
        }
        // From before it started: the number has been given out again.
        record(
            &dir,
            grandchild,
            json!({ "sessionId": "agent", "startedAt": started.ms - 60_000 }),
        );
        assert!(!seen(&dir).iter().any(|s| s.0 == "agent"));

        // Twenty running ones are looked at in a fraction of the time between two looks.
        let fixture = tmp_dir("real-cost");
        for pid in [shell, grandchild, ours] {
            record(
                &fixture,
                pid,
                json!({ "sessionId": format!("s{pid}"), "startedAt": now() }),
            );
        }
        let files = record_files(&fixture);
        let files: Vec<_> = files.iter().cycle().take(20).cloned().collect();
        let began = Instant::now();
        let hosted = hosts(host.live_pids(), Vec::new());
        let live = live_sessions(&files, &system::Processes::now(), &hosted);
        println!("20 live records: {:?}", began.elapsed());
        assert_eq!(live.len(), 3);
        assert!(began.elapsed() < Duration::from_secs(1));

        host.kill("p1").unwrap();
        eventually("the end", || {
            let left = seen(&dir);
            let gone = !left.iter().any(|s| s.0 == "shell" || s.0 == "agent");
            (gone && host.live_pids().is_empty()).then_some(())
        });
    }

    #[test]
    fn managed_acp_neon_chats_appear_in_live_sessions_and_deduplicate_with_disk() {
        let dir = tmp_dir("managed-acp");
        record(&dir, 100, full(100, "claude-sess"));
        let table = Table::new(&[(100, 1, T0 - 4000)]);
        let hosted = hosts(Vec::new(), vec![(100, "ch-claude".into())]);
        let disk = live_sessions(&record_files(&dir), &table, &hosted);

        let managed = vec![
            ManagedChatLive {
                channel_id: "ch-claude".into(),
                session_id: "claude-sess".into(),
                status: ChatStatus::Waiting,
                status_since_ms: Some(T0 + 12_000),
                cwd: "D:/work/a b".into(),
                adapter: AdapterKind::Claude,
                source: crate::sessions::CLAUDE_CODE.into(),
            },
            ManagedChatLive {
                channel_id: "ch-neon".into(),
                session_id: "neon-sess-1".into(),
                status: ChatStatus::Running,
                status_since_ms: Some(T0 + 15_000),
                cwd: "C:/work/alpha".into(),
                adapter: AdapterKind::Acp,
                source: crate::antigravity::ANTIGRAVITY.into(),
            },
        ];

        let merged = merge_managed_chats(disk, &managed);
        assert_eq!(merged.len(), 2);

        // Claude session deduplicated with disk record and enriched with channel_id + source + live status.
        assert_eq!(merged[0].session_id, "claude-sess");
        assert_eq!(merged[0].host_kind, Some(HostKind::Chat));
        assert_eq!(merged[0].channel_id.as_deref(), Some("ch-claude"));
        assert_eq!(merged[0].source.as_deref(), Some("claude-code"));
        assert_eq!(merged[0].status, LiveStatus::Waiting);
        assert_eq!(merged[0].pty_id, None);

        // ACP / Neon session appears even with no ~/.claude/sessions/<pid>.json file!
        assert_eq!(merged[1].session_id, "neon-sess-1");
        assert_eq!(merged[1].host_kind, Some(HostKind::Chat));
        assert_eq!(merged[1].channel_id.as_deref(), Some("ch-neon"));
        assert_eq!(merged[1].source.as_deref(), Some("antigravity"));
        assert_eq!(merged[1].status, LiveStatus::Busy);
        assert_eq!(merged[1].cwd, "C:/work/alpha");
        let neon_json = serde_json::to_value(&merged[1]).unwrap();
        assert_eq!(neon_json["hostKind"], json!("chat"));
        assert_eq!(neon_json["channelId"], json!("ch-neon"));
        assert_eq!(neon_json["source"], json!("antigravity"));

        // Works when disk has zero PID files too (pure ACP/Neon machine).
        let neon_only = merge_managed_chats(Vec::new(), &managed[1..]);
        assert_eq!(neon_only.len(), 1);
        assert_eq!(neon_only[0].session_id, "neon-sess-1");
    }
}
