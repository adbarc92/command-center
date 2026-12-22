//! A Windows Job Object that ends every process in it when its last handle closes: when the
//! [`Job`] is dropped, and when this process dies however it dies, a hard kill included.
//!
//! No breakaway is allowed. Node (libuv) puts each child it starts in a job of its own that does
//! allow it, but jobs nest (Windows 8 and later): a process can only leave a job chain up to the
//! first job that does not let it, so everything the helper starts, and everything that starts,
//! stays in this one.

use std::io;
use std::os::windows::io::{AsRawHandle, RawHandle};
use std::process::Child;

use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectCpuRateControlInformation,
    JobObjectExtendedLimitInformation, SetInformationJobObject,
    JOBOBJECT_CPU_RATE_CONTROL_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_CPU_RATE_CONTROL_ENABLE, JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_LIMIT_PRIORITY_CLASS,
};
use windows_sys::Win32::System::Threading::BELOW_NORMAL_PRIORITY_CLASS;

#[derive(Default)]
pub struct JobPolicy {
    pub below_normal_priority: bool,
    pub cpu_rate_cap_pct: Option<u32>,
}

pub struct Job(HANDLE);

// SAFETY: a job handle is a kernel handle, usable from any thread; `Job` only closes it once.
unsafe impl Send for Job {}
// SAFETY: as above; nothing in `Job` is mutated through `&self`.
unsafe impl Sync for Job {}

impl AsRawHandle for Job {
    fn as_raw_handle(&self) -> RawHandle {
        self.0
    }
}

impl Job {
    pub fn new() -> io::Result<Job> {
        Self::with_policy(JobPolicy::default())
    }

    pub fn worker_isolated(cpu_cap_pct: Option<u32>) -> io::Result<Job> {
        Self::with_policy(JobPolicy {
            below_normal_priority: true,
            cpu_rate_cap_pct: cpu_cap_pct,
        })
    }

    pub fn with_policy(policy: JobPolicy) -> io::Result<Job> {
        // SAFETY: no security attributes and no name: an anonymous job with a default ACL.
        let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        // Owned from here: an early return closes it.
        let job = Job(handle);
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if policy.below_normal_priority {
            info.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_PRIORITY_CLASS;
            info.BasicLimitInformation.PriorityClass = BELOW_NORMAL_PRIORITY_CLASS;
        }
        // SAFETY: the buffer is the size the call is told, and the handle is open.
        let ok = unsafe {
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        if let Some(pct) = policy.cpu_rate_cap_pct {
            let mut cpu = JOBOBJECT_CPU_RATE_CONTROL_INFORMATION {
                ControlFlags: JOB_OBJECT_CPU_RATE_CONTROL_ENABLE
                    | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP,
                ..Default::default()
            };
            cpu.Anonymous.CpuRate = pct.clamp(1, 100) * 100;
            // SAFETY: the job is live and the buffer matches the CPU rate information class.
            let ok = unsafe {
                SetInformationJobObject(
                    job.0,
                    JobObjectCpuRateControlInformation,
                    std::ptr::addr_of!(cpu).cast(),
                    std::mem::size_of_val(&cpu) as u32,
                )
            };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(job)
    }

    /// Put `child` in the job. Whatever it has already started stays outside, so do this before
    /// it starts anything.
    pub fn assign(&self, child: &Child) -> io::Result<()> {
        // SAFETY: both handles are open: the job's by `self`, the process's by `child`.
        let ok = unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle() as HANDLE) };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        // SAFETY: the handle is open and closed only here. When it was the last one, every
        // process in the job is killed.
        unsafe { CloseHandle(self.0) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::JobObjects::{
        JobObjectExtendedLimitInformation, QueryInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
    };

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    #[test]
    fn job_has_kill_on_close_and_no_breakaway() {
        let job = Job::new().unwrap();
        // SAFETY: plain old data, filled in by the call below.
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        // SAFETY: the buffer is the size the call is told, and the handle is open.
        let ok = unsafe {
            QueryInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                (&mut info as *mut JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                std::ptr::null_mut(),
            )
        };
        assert_ne!(ok, 0, "{}", io::Error::last_os_error());
        let flags = info.BasicLimitInformation.LimitFlags;
        assert_ne!(flags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 0, "{flags:#x}");
        assert_eq!(flags & JOB_OBJECT_LIMIT_BREAKAWAY_OK, 0, "{flags:#x}");
        assert_eq!(
            flags & JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
            0,
            "{flags:#x}"
        );
    }

    /// The executable name and parent of every process now running.
    fn processes() -> Vec<(u32, u32, String)> {
        let mut out = Vec::new();
        // SAFETY: the snapshot handle is closed below; the entry is sized as the API requires.
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            assert_ne!(snap, INVALID_HANDLE_VALUE);
            let mut entry: PROCESSENTRY32W = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut more = Process32FirstW(snap, &mut entry) != 0;
            while more {
                let len = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(0);
                let name = String::from_utf16_lossy(&entry.szExeFile[..len]);
                out.push((entry.th32ProcessID, entry.th32ParentProcessID, name));
                more = Process32NextW(snap, &mut entry) != 0;
            }
            CloseHandle(snap);
        }
        out
    }

    /// A handle on the `ping.exe` whose parent is `parent`, once it has started.
    fn wait_for_ping(parent: u32) -> HANDLE {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let ping = processes()
                .into_iter()
                .find(|(_, ppid, name)| *ppid == parent && name.eq_ignore_ascii_case("ping.exe"));
            if let Some((pid, _, _)) = ping {
                // SAFETY: a plain open; the handle is closed by the caller.
                let handle =
                    unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_TERMINATE, 0, pid) };
                assert!(!handle.is_null(), "{}", io::Error::last_os_error());
                return handle;
            }
            assert!(Instant::now() < deadline, "no ping.exe under {parent}");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// Whether `process` ends within `ms`. Kills it either way, so a failing test leaves no
    /// stray `ping` behind.
    fn ends_within(process: HANDLE, ms: u32) -> bool {
        // SAFETY: the handle is open, and closed here.
        unsafe {
            let ended = WaitForSingleObject(process, ms) == WAIT_OBJECT_0;
            TerminateProcess(process, 1);
            CloseHandle(process);
            ended
        }
    }

    #[test]
    fn dropping_the_job_kills_a_grandchild() {
        let job = Job::new().unwrap();
        // `cmd` waits for a line before it starts anything, as the helper waits for `go`. Then it
        // leaves `ping` running behind it and exits: an orphan no tree walk could find.
        let mut cmd = Command::new("cmd.exe")
            .raw_arg("/d /c set /p gate= & start /b ping -n 100 127.0.0.1")
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        job.assign(&cmd).unwrap();
        cmd.stdin.take().unwrap().write_all(b"go\r\n").unwrap();
        let ping = wait_for_ping(cmd.id());

        drop(job);
        assert!(ends_within(ping, 2000), "ping outlived the job");
        let _ = cmd.wait();
    }

    #[test]
    fn dropping_the_job_kills_what_node_starts_inside_its_own_jobs() {
        let Some(node) = super::super::find_node() else {
            eprintln!("node is not on PATH; skipped");
            return;
        };
        let job = Job::new().unwrap();
        // Node puts what it spawns in libuv's own job, which allows breakaway; a detached child
        // it starts outside that job. Both must stay in ours.
        let script = r#"
            process.stdin.once('data', () => {
              const { spawn } = require('child_process');
              const args = ['/d', '/c', 'start', '/b', 'ping', '-n', '100', '127.0.0.1'];
              const plain = spawn('cmd.exe', args, { stdio: 'ignore', windowsHide: true });
              const detached = spawn('cmd.exe', args, { stdio: 'ignore', windowsHide: true, detached: true });
              process.stdout.write(plain.pid + ' ' + detached.pid + '\n');
            });
            setInterval(() => {}, 1000);
        "#;
        let mut node = Command::new(node)
            .args(["-e", script])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        job.assign(&node).unwrap();
        let mut stdin = node.stdin.take().unwrap();
        stdin.write_all(b"go\n").unwrap();
        let mut line = String::new();
        BufReader::new(node.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let pids: Vec<u32> = line
            .split_whitespace()
            .map(|p| p.parse().unwrap())
            .collect();
        assert_eq!(pids.len(), 2, "{line:?}");
        let pings: Vec<HANDLE> = pids.iter().map(|&cmd| wait_for_ping(cmd)).collect();

        drop(job);
        let ended: Vec<bool> = pings.into_iter().map(|p| ends_within(p, 2000)).collect();
        // Should be dead already; if the job failed, a live `node` would hold the test's pipes.
        let _ = node.kill();
        let _ = node.wait();
        assert_eq!(
            ended,
            [true, true],
            "[plain, detached] ping ended with the job"
        );
    }
}
