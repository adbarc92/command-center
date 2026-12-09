//! Starting the daemon: from its own copy under `<data>/sessiond/builds/<build id>/`, detached
//! from the app, so that an update can replace the app's files and a quit or crash of the app
//! does not end it. And the daemon's own `main`.

use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use sha2::{Digest, Sha256};

use crate::layout::Layout;

pub const EXE_NAME: &str = if cfg!(windows) {
    "vantage-sessiond.exe"
} else {
    "vantage-sessiond"
};

/// The build id: a hash of the daemon's executable. Two builds never share one, even when both
/// say version 0.1.0.
pub fn build_id(exe: &Path) -> io::Result<String> {
    let mut file = std::fs::File::open(exe)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(crate::hex(&hasher.finalize()))
}

/// Where the copy of build `build_id` runs from.
pub fn installed_path(layout: &Layout, build_id: &str) -> PathBuf {
    let folder: String = build_id.chars().take(16).collect();
    layout.builds.join(folder).join(EXE_NAME)
}

/// Copy `source` under `builds/`, unless an identical copy is there. A copy whose contents do not
/// match its build id is not used.
pub fn install(source: &Path, layout: &Layout) -> Result<PathBuf, String> {
    let id = build_id(source).map_err(|e| format!("cannot read {}: {e}", source.display()))?;
    let dest = installed_path(layout, &id);
    if dest.exists() {
        if build_id(&dest).ok().as_deref() == Some(id.as_str()) {
            return Ok(dest);
        }
        // Not the build its folder names. In use, it cannot be replaced, and is not used.
        std::fs::remove_file(&dest)
            .map_err(|e| format!("a session host copy does not match its build ({e})"))?;
    }
    let dir = dest.parent().expect("a folder");
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let tmp = dir.join(format!("{EXE_NAME}.{}.tmp", std::process::id()));
    std::fs::copy(source, &tmp).map_err(|e| format!("copying the session host: {e}"))?;
    if build_id(&tmp).ok().as_deref() != Some(id.as_str()) {
        let _ = std::fs::remove_file(&tmp);
        return Err("the copied session host does not match its build".to_owned());
    }
    std::fs::rename(&tmp, &dest).map_err(|e| format!("installing the session host: {e}"))?;
    Ok(dest)
}

/// Why this app must host its sessions itself, if it must: it is elevated or root, or it runs in
/// a Windows job that would take the daemon down with it.
pub fn cannot_use_daemon() -> Option<String> {
    if crate::access::elevated() {
        return Some("Vantage runs elevated; a session host is never started for it".to_owned());
    }
    #[cfg(windows)]
    if job_forbids_breakaway() && !job_is_allowed() {
        return Some("Vantage runs in a job its session host could not leave".to_owned());
    }
    None
}

/// For tests run under a harness that holds every process in a job of its own, which outlives
/// the app: `VANTAGE_SESSIOND_IN_JOB=1` lets the daemon start in that job. The daemon then ends
/// with the job, not with the app.
#[cfg(windows)]
fn job_is_allowed() -> bool {
    std::env::var_os("VANTAGE_SESSIOND_IN_JOB").is_some_and(|v| v == "1")
}

#[cfg(windows)]
fn job_forbids_breakaway() -> bool {
    use windows_sys::Win32::System::JobObjects::{
        IsProcessInJob, JobObjectExtendedLimitInformation, QueryInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
        JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
    };
    use windows_sys::Win32::System::Threading::GetCurrentProcess;
    let mut in_job = 0;
    // SAFETY: our own process; plain out-parameter.
    if unsafe { IsProcessInJob(GetCurrentProcess(), std::ptr::null_mut(), &mut in_job) } == 0
        || in_job == 0
    {
        return false;
    }
    // SAFETY: all-zero is valid; the call fills it in.
    let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    // SAFETY: the job this process is in (null), a buffer of the size given.
    let ok = unsafe {
        QueryInformationJobObject(
            std::ptr::null_mut(),
            JobObjectExtendedLimitInformation,
            (&mut info as *mut JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            std::ptr::null_mut(),
        )
    };
    ok != 0
        && info.BasicLimitInformation.LimitFlags
            & (JOB_OBJECT_LIMIT_BREAKAWAY_OK | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK)
            == 0
}

/// Start `exe` detached: no console, out of the app's job and process group (Windows), in a
/// session of its own (elsewhere). It is not waited for.
pub fn spawn_detached(exe: &Path, data: &Path) -> Result<(), String> {
    let mut command = std::process::Command::new(exe);
    command
        .arg("--data")
        .arg(data)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
        let breakaway = if job_forbids_breakaway() && job_is_allowed() {
            0
        } else {
            CREATE_BREAKAWAY_FROM_JOB
        };
        command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | breakaway);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: `setsid` is async-signal-safe.
        unsafe {
            command.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("cannot start the session host: {e}"))?;
    // Reaped when it exits, so no zombie is left on Unix.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

/// The daemon's `main`: `vantage-sessiond --data <app local data folder>`.
pub fn daemon_main() -> i32 {
    let mut args = std::env::args_os().skip(1);
    let mut data = None;
    while let Some(arg) = args.next() {
        if arg == "--data" {
            data = args.next().map(PathBuf::from);
        }
    }
    let Some(data) = data.filter(|d| d.is_absolute()) else {
        eprintln!("usage: vantage-sessiond --data <folder>");
        return 2;
    };
    if crate::access::elevated() {
        // Otherwise an ordinary program of the same user could drive an elevated daemon.
        return 3;
    }
    let layout = Layout::new(&data);
    if crate::access::prepare_run_dir(&layout).is_err() {
        return 4;
    }
    let log = file_log(&layout.log());
    let exe = std::env::current_exe().unwrap_or_default();
    let Ok(build_id) = build_id(&exe) else {
        log("cannot read this program to know its build");
        return 7;
    };
    let mut options = match crate::server::Options::new(layout, build_id) {
        Ok(options) => options,
        Err(e) => {
            log(&format!("cannot tell who this is: {e}"));
            return 5;
        }
    };
    options.log = log.clone();
    match crate::server::start(options) {
        Ok(Some(running)) => {
            running.wait();
            0
        }
        Ok(None) => {
            log("another session host holds the lock");
            0
        }
        Err(e) => {
            log(&format!("cannot start: {e}"));
            6
        }
    }
}

/// Lines appended to the daemon's log, which is started again when it passes 1 MiB.
fn file_log(path: &Path) -> Arc<dyn Fn(&str) + Send + Sync> {
    if std::fs::metadata(path).is_ok_and(|m| m.len() > 1024 * 1024) {
        let _ = std::fs::rename(path, path.with_extension("log.old"));
    }
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .ok();
    let file = Mutex::new(file);
    Arc::new(move |line: &str| {
        use std::io::Write;
        if let Some(file) = file.lock().unwrap().as_mut() {
            let _ = writeln!(file, "{} {line}", crate::now_ms());
        }
    })
}
