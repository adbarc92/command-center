use app_lib::workers::{WorkerLimiter, HIGH_CPU_THRESHOLD_PCT};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{mpsc, Arc};
use std::time::Duration;

const WAIT: Duration = Duration::from_secs(5);

#[test]
fn permits_bound_concurrency_and_release_on_drop_and_unwind() {
    let limiter = Arc::new(WorkerLimiter::new(
        2,
        HIGH_CPU_THRESHOLD_PCT,
        Arc::new(|| None),
    ));
    assert_eq!(limiter.effective_limit(None), 2);
    let first = limiter.acquire();
    let second = limiter.acquire();
    let (tx, rx) = mpsc::channel();
    let other = Arc::clone(&limiter);
    let waiter = std::thread::spawn(move || {
        tx.send(()).unwrap();
        let _permit = other.acquire();
        tx.send(()).unwrap();
        panic!("unwind while holding a permit");
    });
    rx.recv_timeout(WAIT).unwrap();
    assert_eq!(
        rx.recv_timeout(Duration::from_millis(100)),
        Err(mpsc::RecvTimeoutError::Timeout)
    );
    drop(first);
    rx.recv_timeout(WAIT).unwrap();
    assert!(waiter.join().is_err());

    // The other original permit is still live. Only the unwound slot is free.
    let (tx, rx) = mpsc::channel();
    let other = Arc::clone(&limiter);
    let next = std::thread::spawn(move || {
        let _permit = other.acquire();
        tx.send(()).unwrap();
    });
    rx.recv_timeout(WAIT).unwrap();
    next.join().unwrap();
    drop(second);
}

#[test]
fn high_cpu_blocks_a_second_worker_until_load_drops_without_a_release() {
    let cpu = Arc::new(AtomicU8::new(84));
    let sample = Arc::clone(&cpu);
    let (sample_tx, sample_rx) = mpsc::channel();
    let limiter = Arc::new(WorkerLimiter::new(
        2,
        HIGH_CPU_THRESHOLD_PCT,
        Arc::new(move || {
            let pct = sample.load(Ordering::SeqCst);
            sample_tx.send(pct).unwrap();
            Some(pct)
        }),
    ));
    assert_eq!(limiter.effective_limit(Some(84)), 2);
    assert_eq!(limiter.effective_limit(Some(85)), 1);
    assert_eq!(limiter.effective_limit(Some(100)), 1);
    let first = limiter.acquire();
    cpu.store(85, Ordering::SeqCst);
    let (tx, rx) = mpsc::channel();
    let other = Arc::clone(&limiter);
    let waiter = std::thread::spawn(move || {
        let _permit = other.acquire();
        tx.send(()).unwrap();
    });
    while sample_rx.recv_timeout(WAIT).unwrap() != 85 {}
    assert_eq!(
        rx.recv_timeout(Duration::from_millis(100)),
        Err(mpsc::RecvTimeoutError::Timeout)
    );
    cpu.store(84, Ordering::SeqCst);
    rx.recv_timeout(WAIT).unwrap();
    waiter.join().unwrap();
    drop(first);
}

#[cfg(windows)]
#[test]
fn isolated_job_lowers_child_priority_caps_cpu_and_kills_on_close() {
    use app_lib::workers::DEFAULT_WORKER_CPU_CAP_PCT;
    use app_lib::Job;
    use std::os::windows::{io::AsRawHandle, process::CommandExt};
    use std::process::{Command, Stdio};
    use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
    use windows_sys::Win32::System::JobObjects::*;
    use windows_sys::Win32::System::Threading::{
        GetPriorityClass, WaitForSingleObject, BELOW_NORMAL_PRIORITY_CLASS, CREATE_NO_WINDOW,
    };

    assert_eq!(DEFAULT_WORKER_CPU_CAP_PCT, 75);
    let job = Job::worker_isolated(Some(DEFAULT_WORKER_CPU_CAP_PCT)).unwrap();
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    let mut cpu = JOBOBJECT_CPU_RATE_CONTROL_INFORMATION::default();
    // SAFETY: each query has a live job and the matching output type and size.
    unsafe {
        assert_ne!(
            QueryInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                std::ptr::addr_of_mut!(limits).cast(),
                std::mem::size_of_val(&limits) as u32,
                std::ptr::null_mut(),
            ),
            0
        );
        assert_ne!(
            QueryInformationJobObject(
                job.as_raw_handle(),
                JobObjectCpuRateControlInformation,
                std::ptr::addr_of_mut!(cpu).cast(),
                std::mem::size_of_val(&cpu) as u32,
                std::ptr::null_mut(),
            ),
            0
        );
    }
    let basic = limits.BasicLimitInformation;
    assert_eq!(
        basic.LimitFlags,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_PRIORITY_CLASS
    );
    assert_eq!(basic.PriorityClass, BELOW_NORMAL_PRIORITY_CLASS);
    assert_eq!(
        cpu.ControlFlags,
        JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP
    );
    // SAFETY: HARD_CAP selects the CpuRate member.
    assert_eq!(unsafe { cpu.Anonymous.CpuRate }, 7500);

    // Keep the shell blocked on stdin. Only assignment should lower its priority.
    let mut child = Command::new("cmd.exe")
        .args(["/d", "/q", "/k"])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    job.assign(&child).unwrap();
    // SAFETY: child owns the process handle throughout both calls.
    let priority = unsafe { GetPriorityClass(child.as_raw_handle()) };
    drop(job);
    let result = unsafe { WaitForSingleObject(child.as_raw_handle(), 5000) };
    child.wait().unwrap();
    assert_eq!(priority, BELOW_NORMAL_PRIORITY_CLASS);
    assert_eq!(result, WAIT_OBJECT_0);
}
