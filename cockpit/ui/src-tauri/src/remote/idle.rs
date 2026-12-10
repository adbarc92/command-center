//! Reading the desk's idle time and screen-lock state for Web Push (R4).
//!
//! Verified on Windows by Probe 4 (`docs/runs/remote-control-probes.md`):
//! - Idle time: `GetLastInputInfo` subtracted (wrapping) from `GetTickCount`.
//! - Screen lock: `WTSQuerySessionInformationW(..., WTSSessionInfoEx)` reading
//!   `WTSINFOEX_LEVEL1_W.SessionFlags` at byte offset 16 (`0` = locked, `1` = unlocked,
//!   `-1` = unknown).
//!
//! On macOS and Linux, clean platform hooks return what is available without failing builds.

use std::time::Duration;

/// Snapshot of whether the operator is at the desk.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DeskPresence {
    /// Time since last keyboard or mouse input, if readable on this OS.
    pub idle: Option<Duration>,
    /// Whether the user's screen / session is locked.
    pub locked: bool,
}

impl DeskPresence {
    /// Spec (Push): push only when the desk has been idle for at least `threshold` OR its screen
    /// is locked.
    pub fn away(&self, threshold: Duration) -> bool {
        self.locked || self.idle.is_some_and(|d| d >= threshold)
    }
}

/// Read the desk's current idle time and lock state from the operating system.
pub fn current_presence() -> DeskPresence {
    imp::current_presence()
}

#[cfg(windows)]
mod imp {
    use super::DeskPresence;
    use std::ffi::c_void;
    use std::ptr::null_mut;
    use std::time::Duration;

    use windows_sys::Win32::System::RemoteDesktop::{
        ProcessIdToSessionId, WTSFreeMemory, WTSQuerySessionInformationW, WTSSessionInfoEx,
        WTS_CURRENT_SERVER_HANDLE,
    };
    use windows_sys::Win32::System::SystemInformation::GetTickCount;
    use windows_sys::Win32::System::Threading::GetCurrentProcessId;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};

    /// `WTSINFOEX_LEVEL1_W.SessionFlags` is at byte offset 16 (after 8-byte aligned union header).
    /// Values: 0 = WTS_SESSIONSTATE_LOCK, 1 = WTS_SESSIONSTATE_UNLOCK, -1 = UNKNOWN.
    const SESSION_FLAGS_OFFSET: usize = 16;

    pub fn current_presence() -> DeskPresence {
        DeskPresence {
            idle: idle_duration(),
            locked: is_session_locked(),
        }
    }

    fn idle_duration() -> Option<Duration> {
        let mut info = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        // SAFETY: `info` has `cbSize` set and is valid for writing.
        let ok = unsafe { GetLastInputInfo(&mut info) };
        if ok == 0 {
            return None;
        }
        // SAFETY: `GetTickCount` has no preconditions.
        let now = unsafe { GetTickCount() };
        let elapsed_ms = now.wrapping_sub(info.dwTime);
        Some(Duration::from_millis(u64::from(elapsed_ms)))
    }

    fn is_session_locked() -> bool {
        let mut session_id = 0u32;
        // SAFETY: valid out pointer.
        let pid = unsafe { GetCurrentProcessId() };
        if unsafe { ProcessIdToSessionId(pid, &mut session_id) } == 0 {
            return false;
        }
        let mut buf: *mut u16 = null_mut();
        let mut bytes = 0u32;
        // SAFETY: `WTSQuerySessionInformationW` allocates `buf` on success; freed via `WTSFreeMemory`.
        let ok = unsafe {
            WTSQuerySessionInformationW(
                WTS_CURRENT_SERVER_HANDLE,
                session_id,
                WTSSessionInfoEx,
                &mut buf,
                &mut bytes,
            )
        };
        if ok == 0 || buf.is_null() {
            return false;
        }
        let locked = if (bytes as usize) >= SESSION_FLAGS_OFFSET + 4 {
            // SAFETY: checked buffer length >= 20 bytes; reading 4-byte i32 at offset 16.
            let raw = unsafe {
                let ptr = (buf as *const u8).add(SESSION_FLAGS_OFFSET) as *const i32;
                std::ptr::read_unaligned(ptr)
            };
            // 0 = locked, 1 = unlocked, -1 = unknown (treated as not locked, rely on idle).
            raw == 0
        } else {
            false
        };
        // SAFETY: `buf` was allocated by `WTSQuerySessionInformationW`.
        unsafe {
            WTSFreeMemory(buf as *mut c_void);
        }
        locked
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use super::DeskPresence;
    use std::time::Duration;

    // CoreGraphics `CGEventSourceSecondsSinceLastEventType` (kCGEventSourceStateCombinedSessionState = 0,
    // kCGAnyInputEventType = !0u32).
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(state_id: i32, event_type: u32) -> f64;
    }

    pub fn current_presence() -> DeskPresence {
        // SAFETY: pure CoreGraphics query taking scalar arguments.
        let secs = unsafe { CGEventSourceSecondsSinceLastEventType(0, u32::MAX) };
        let idle = if secs.is_finite() && secs >= 0.0 {
            Some(Duration::from_secs_f64(secs))
        } else {
            None
        };
        DeskPresence {
            idle,
            locked: false,
        }
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
mod imp {
    use super::DeskPresence;

    pub fn current_presence() -> DeskPresence {
        // Linux desktops vary across Wayland/X11/logind; when unreadable, stay conservative
        // (unknown idle, unlocked) rather than falsely assuming the desk is idle.
        DeskPresence {
            idle: None,
            locked: false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn away_holds_when_locked_or_idle_past_threshold() {
        let two_min = Duration::from_secs(120);
        assert!(!DeskPresence {
            idle: Some(Duration::from_secs(30)),
            locked: false,
        }
        .away(two_min));
        assert!(DeskPresence {
            idle: Some(Duration::from_secs(120)),
            locked: false,
        }
        .away(two_min));
        assert!(DeskPresence {
            idle: Some(Duration::from_secs(0)),
            locked: true,
        }
        .away(two_min));
        assert!(DeskPresence {
            idle: None,
            locked: true,
        }
        .away(two_min));
        assert!(!DeskPresence {
            idle: None,
            locked: false,
        }
        .away(two_min));
    }

    #[cfg(windows)]
    #[test]
    fn windows_presence_reads_idle_without_error() {
        let p = current_presence();
        assert!(p.idle.is_some());
    }
}
