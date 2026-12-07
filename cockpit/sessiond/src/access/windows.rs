//! Windows: a named pipe the operating system closes to everyone but the user, and the peer
//! checks at both ends.

use std::ffi::OsString;
use std::io::{self, Read, Write};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, LocalFree, ERROR_BROKEN_PIPE, ERROR_IO_PENDING, ERROR_NO_DATA,
    ERROR_OPERATION_ABORTED, ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED, ERROR_PIPE_NOT_CONNECTED,
    GENERIC_READ, GENERIC_WRITE, HANDLE, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows_sys::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, RevertToSelf, TokenElevation,
    TokenIntegrityLevel, TokenUser, PSECURITY_DESCRIPTOR, PSID, SECURITY_ATTRIBUTES,
    TOKEN_ELEVATION, TOKEN_MANDATORY_LABEL, TOKEN_QUERY, TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, ReadFile, WriteFile, CREATE_NEW, FILE_ATTRIBUTE_NORMAL,
    FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, OPEN_EXISTING, PIPE_ACCESS_DUPLEX,
    SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT,
};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeClientSessionId, GetNamedPipeServerProcessId,
    ImpersonateNamedPipeClient, WaitNamedPipeW, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS,
    PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
};
use windows_sys::Win32::System::RemoteDesktop::ProcessIdToSessionId;
use windows_sys::Win32::System::Threading::{
    CreateEventW, GetCurrentProcess, GetCurrentThread, OpenProcess, OpenProcessToken,
    OpenThreadToken, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

use super::{Identity, ServerProcess};
use crate::layout::Layout;

/// Every pipe of ours is named this, then random hex.
pub const PIPE_PREFIX: &str = r"\\.\pipe\vantage-sessiond-";
const PIPE_BUFFER: u32 = 64 * 1024;

fn wide(s: &str) -> Vec<u16> {
    std::ffi::OsStr::new(s).encode_wide().chain([0]).collect()
}

fn wide_path(p: &Path) -> Vec<u16> {
    p.as_os_str().encode_wide().chain([0]).collect()
}

fn last_error() -> io::Error {
    io::Error::last_os_error()
}

/// A handle closed when dropped.
struct Owned(HANDLE);

impl Drop for Owned {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            // SAFETY: we own the handle.
            unsafe { CloseHandle(self.0) };
        }
    }
}

// SAFETY: a kernel handle may be used from any thread.
unsafe impl Send for Owned {}
unsafe impl Sync for Owned {}

// ---------------------------------------------------------------------------------------------
// Identities
// ---------------------------------------------------------------------------------------------

fn token_info(token: HANDLE, class: i32) -> io::Result<Vec<u64>> {
    let mut len = 0u32;
    // SAFETY: asking for the size with no buffer.
    unsafe { GetTokenInformation(token, class, std::ptr::null_mut(), 0, &mut len) };
    // u64s, so the structures in it are aligned.
    let mut buf = vec![0u64; (len as usize).div_ceil(8).max(1)];
    // SAFETY: the buffer is at least `len` bytes.
    let ok = unsafe { GetTokenInformation(token, class, buf.as_mut_ptr().cast(), len, &mut len) };
    if ok == 0 {
        return Err(last_error());
    }
    Ok(buf)
}

fn sid_string(sid: PSID) -> io::Result<String> {
    let mut text: *mut u16 = std::ptr::null_mut();
    // SAFETY: a valid SID; the string is freed below.
    if unsafe { ConvertSidToStringSidW(sid, &mut text) } == 0 {
        return Err(last_error());
    }
    // SAFETY: a NUL-terminated string the call allocated.
    let s = unsafe {
        let len = (0..).take_while(|&i| *text.add(i) != 0).count();
        String::from_utf16_lossy(std::slice::from_raw_parts(text, len))
    };
    // SAFETY: allocated by the call above.
    unsafe { LocalFree(text.cast()) };
    Ok(s)
}

/// The user and the integrity level of `token`.
fn token_identity(token: HANDLE) -> io::Result<(String, u32)> {
    let user = token_info(token, TokenUser)?;
    // SAFETY: the buffer holds a TOKEN_USER.
    let user = sid_string(unsafe { (*(user.as_ptr() as *const TOKEN_USER)).User.Sid })?;
    let label = token_info(token, TokenIntegrityLevel)?;
    // SAFETY: the buffer holds a TOKEN_MANDATORY_LABEL whose SID has at least one sub-authority.
    let level = unsafe {
        let sid = (*(label.as_ptr() as *const TOKEN_MANDATORY_LABEL))
            .Label
            .Sid;
        let count = *GetSidSubAuthorityCount(sid);
        *GetSidSubAuthority(sid, u32::from(count.max(1)) - 1)
    };
    Ok((user, level))
}

fn session_of(pid: u32) -> Option<u32> {
    let mut session = 0;
    // SAFETY: plain out-parameter.
    (unsafe { ProcessIdToSessionId(pid, &mut session) } != 0).then_some(session)
}

pub fn current_identity() -> io::Result<Identity> {
    let mut token = std::ptr::null_mut();
    // SAFETY: our own process's token, closed by `Owned`.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(last_error());
    }
    let token = Owned(token);
    let (user, level) = token_identity(token.0)?;
    Ok(Identity {
        user,
        integrity: Some(level),
        login: session_of(std::process::id()),
    })
}

/// Fails closed: if the system cannot say, this counts as elevated.
pub fn elevated() -> bool {
    let mut token = std::ptr::null_mut();
    // SAFETY: our own process's token, closed by `Owned`.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return true;
    }
    let token = Owned(token);
    token_info(token.0, TokenElevation)
        // SAFETY: the buffer holds a TOKEN_ELEVATION.
        .map(|buf| unsafe { (*(buf.as_ptr() as *const TOKEN_ELEVATION)).TokenIsElevated != 0 })
        .unwrap_or(true)
}

/// The SID of this process's integrity level, for a mandatory label.
fn label_sid(me: &Identity) -> String {
    format!("S-1-16-{}", me.integrity.unwrap_or(8192))
}

// ---------------------------------------------------------------------------------------------
// Security descriptors
// ---------------------------------------------------------------------------------------------

struct Descriptor(PSECURITY_DESCRIPTOR);

impl Descriptor {
    fn from_sddl(sddl: &str) -> io::Result<Descriptor> {
        let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        let text = wide(sddl);
        // SAFETY: a NUL-terminated string; the descriptor is freed on drop.
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                text.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(last_error());
        }
        Ok(Descriptor(sd))
    }

    fn attributes(&self) -> SECURITY_ATTRIBUTES {
        SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: self.0,
            bInheritHandle: 0,
        }
    }
}

impl Drop for Descriptor {
    fn drop(&mut self) {
        // SAFETY: allocated by ConvertStringSecurityDescriptorToSecurityDescriptorW.
        unsafe { LocalFree(self.0) };
    }
}

// SAFETY: read-only once made.
unsafe impl Send for Descriptor {}
unsafe impl Sync for Descriptor {}

/// The pipe's: the network denied outright, then the user alone allowed; lower integrity levels
/// may neither write to it nor read from it.
pub fn pipe_sddl(me: &Identity) -> String {
    format!(
        "D:P(D;;GA;;;NU)(A;;GA;;;{})S:(ML;;NWNR;;;{})",
        me.user,
        label_sid(me)
    )
}

/// A file only the user can open, and lower integrity levels cannot read.
pub fn create_private_file(path: &Path, contents: &[u8]) -> io::Result<()> {
    let me = current_identity()?;
    let sd = Descriptor::from_sddl(&format!(
        "D:P(A;;FA;;;{})S:(ML;;NWNR;;;{})",
        me.user,
        label_sid(&me)
    ))?;
    let sa = sd.attributes();
    let name = wide_path(path);
    // SAFETY: valid arguments; the handle is closed by `File`.
    let handle = unsafe {
        CreateFileW(
            name.as_ptr(),
            GENERIC_WRITE,
            0,
            &sa,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(last_error());
    }
    use std::os::windows::io::FromRawHandle;
    // SAFETY: a file handle we own.
    let mut file = unsafe { std::fs::File::from_raw_handle(handle) };
    file.write_all(contents)?;
    file.sync_all()
}

/// The folder for the lock, the token and `endpoint.json`. Under the user's local app data, whose
/// permissions are the user's alone.
pub fn prepare_run_dir(layout: &Layout) -> io::Result<()> {
    std::fs::create_dir_all(&layout.dir)?;
    std::fs::create_dir_all(&layout.run)
}

// ---------------------------------------------------------------------------------------------
// The stream
// ---------------------------------------------------------------------------------------------

struct Pipe {
    /// Taken for reading by every operation for as long as it lasts, and for writing by
    /// `shutdown` to close the handle once none is under way.
    handle: RwLock<Option<Owned>>,
    closed: AtomicBool,
}

/// One end of a connection. Clones share the pipe: one thread may read while another writes.
#[derive(Clone)]
pub struct Stream(Arc<Pipe>);

impl Stream {
    fn new(handle: HANDLE) -> Stream {
        Stream(Arc::new(Pipe {
            handle: RwLock::new(Some(Owned(handle))),
            closed: AtomicBool::new(false),
        }))
    }

    pub fn try_clone(&self) -> io::Result<Stream> {
        Ok(self.clone())
    }

    /// The handle, for a call that does not wait.
    fn with_handle<T>(&self, f: impl FnOnce(HANDLE) -> io::Result<T>) -> io::Result<T> {
        let handle = self.0.handle.read().unwrap();
        match handle.as_ref() {
            Some(handle) => f(handle.0),
            None => Err(io::ErrorKind::BrokenPipe.into()),
        }
    }

    /// One overlapped operation, waited for.
    fn overlapped(&self, op: impl FnOnce(HANDLE, *mut OVERLAPPED) -> i32) -> io::Result<usize> {
        let guard = self.0.handle.read().unwrap();
        let handle = match guard.as_ref() {
            Some(handle) if !self.0.closed.load(Ordering::SeqCst) => handle.0,
            _ => return Err(io::ErrorKind::BrokenPipe.into()),
        };
        let result = (|| {
            // SAFETY: an unnamed manual-reset event, closed by `Owned`.
            let event = Owned(unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) });
            if event.0.is_null() {
                return Err(last_error());
            }
            // SAFETY: all-zero is a valid OVERLAPPED.
            let mut ov: OVERLAPPED = unsafe { std::mem::zeroed() };
            ov.hEvent = event.0;
            if op(handle, &mut ov) == 0 {
                // SAFETY: no arguments.
                let err = unsafe { GetLastError() };
                if err != ERROR_IO_PENDING {
                    return Err(io::Error::from_raw_os_error(err as i32));
                }
            }
            let mut n = 0u32;
            // SAFETY: `ov` stays alive until the operation is over, which this waits for.
            if unsafe { GetOverlappedResult(handle, &ov, &mut n, 1) } == 0 {
                return Err(last_error());
            }
            Ok(n as usize)
        })();
        drop(guard);
        result
    }

    /// End the connection: what is under way is cancelled, nothing more goes through, and the
    /// handle is closed, so the other end sees the end of the stream after what was written. (Not
    /// `DisconnectNamedPipe`, which would throw away what the other end has not read yet, such as
    /// a refusal.)
    pub fn shutdown(&self) {
        if self.0.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            if let Ok(mut handle) = self.0.handle.try_write() {
                handle.take();
                return;
            }
            if let Ok(handle) = self.0.handle.try_read() {
                if let Some(handle) = handle.as_ref() {
                    // SAFETY: cancels this process's operations on our handle.
                    unsafe { CancelIoEx(handle.0, std::ptr::null()) };
                }
            }
            if Instant::now() > deadline {
                return;
            }
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    /// The daemon's view of the client. Only after the client has written something: Windows
    /// lets a pipe's server take on its client's identity only then.
    pub fn peer_identity(&self) -> io::Result<Identity> {
        // With the handle held, so that a shutdown cannot close it meanwhile.
        self.with_handle(|pipe| {
            // SAFETY: our pipe handle. Reverted below whatever happens.
            if unsafe { ImpersonateNamedPipeClient(pipe) } == 0 {
                return Err(last_error());
            }
            let mut token = std::ptr::null_mut();
            // SAFETY: the thread's impersonation token, opened as ourselves.
            let opened = unsafe { OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, 1, &mut token) };
            let error = (opened == 0).then(last_error);
            // SAFETY: no arguments. A thread that cannot stop impersonating must not go on.
            if unsafe { RevertToSelf() } == 0 {
                std::process::abort();
            }
            if let Some(error) = error {
                return Err(error);
            }
            let token = Owned(token);
            let (user, level) = token_identity(token.0)?;
            let mut session = 0u32;
            // SAFETY: our pipe handle, plain out-parameter.
            if unsafe { GetNamedPipeClientSessionId(pipe, &mut session) } == 0 {
                return Err(last_error());
            }
            Ok(Identity {
                user,
                integrity: Some(level),
                login: Some(session),
            })
        })
    }

    /// The client's view of the daemon: the process that made the pipe.
    pub fn server_process(&self) -> io::Result<ServerProcess> {
        let mut pid = 0u32;
        self.with_handle(|pipe| {
            // SAFETY: our pipe handle, plain out-parameter.
            if unsafe { GetNamedPipeServerProcessId(pipe, &mut pid) } == 0 {
                return Err(last_error());
            }
            Ok(())
        })?;
        // SAFETY: closed by `Owned`.
        let process = Owned(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) });
        if process.0.is_null() {
            return Err(last_error());
        }
        let mut buf = vec![0u16; 32 * 1024];
        let mut len = buf.len() as u32;
        // SAFETY: the buffer is `len` characters.
        if unsafe { QueryFullProcessImageNameW(process.0, 0, buf.as_mut_ptr(), &mut len) } == 0 {
            return Err(last_error());
        }
        let exe = PathBuf::from(OsString::from_wide(&buf[..len as usize]));
        let mut token = std::ptr::null_mut();
        // SAFETY: closed by `Owned`.
        if unsafe { OpenProcessToken(process.0, TOKEN_QUERY, &mut token) } == 0 {
            return Err(last_error());
        }
        let token = Owned(token);
        let (user, level) = token_identity(token.0)?;
        Ok(ServerProcess {
            identity: Identity {
                user,
                integrity: Some(level),
                login: session_of(pid),
            },
            pid,
            exe,
        })
    }
}

impl Read for Stream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let len = buf.len().min(u32::MAX as usize) as u32;
        let ptr = buf.as_mut_ptr();
        match self.overlapped(|h, ov| {
            // SAFETY: the buffer outlives the operation, which `overlapped` waits for.
            unsafe { ReadFile(h, ptr, len, std::ptr::null_mut(), ov) }
        }) {
            Ok(n) => Ok(n),
            // The other end has gone, or this one was shut down: the end of the stream.
            Err(e)
                if matches!(
                    e.raw_os_error().map(|c| c as u32),
                    Some(ERROR_BROKEN_PIPE)
                        | Some(ERROR_PIPE_NOT_CONNECTED)
                        | Some(ERROR_NO_DATA)
                        | Some(ERROR_OPERATION_ABORTED)
                ) || e.kind() == io::ErrorKind::BrokenPipe =>
            {
                Ok(0)
            }
            Err(e) => Err(e),
        }
    }
}

impl Write for Stream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let len = buf.len().min(u32::MAX as usize) as u32;
        let ptr = buf.as_ptr();
        self.overlapped(|h, ov| {
            // SAFETY: the buffer outlives the operation, which `overlapped` waits for.
            unsafe { WriteFile(h, ptr, len, std::ptr::null_mut(), ov) }
        })
        .and_then(|n| {
            if n == 0 && !buf.is_empty() {
                Err(io::ErrorKind::WriteZero.into())
            } else {
                Ok(n)
            }
        })
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

// ---------------------------------------------------------------------------------------------
// The listener and connecting
// ---------------------------------------------------------------------------------------------

/// The daemon's end. One instance is always listening, so the name is never free for someone
/// else to take.
pub struct Listener {
    name: String,
    descriptor: Descriptor,
    next: Mutex<Option<Owned>>,
}

impl Listener {
    /// A pipe with a new random name. The first instance is made with
    /// `FILE_FLAG_FIRST_PIPE_INSTANCE`: if the name is somebody else's, this fails.
    pub fn bind(_layout: &Layout) -> io::Result<Listener> {
        let me = current_identity()?;
        let name = format!("{PIPE_PREFIX}{}", super::new_token()?);
        Self::bind_named(&name, &pipe_sddl(&me))
    }

    pub(crate) fn bind_named(name: &str, sddl: &str) -> io::Result<Listener> {
        let descriptor = Descriptor::from_sddl(sddl)?;
        let first = create_instance(name, &descriptor, true)?;
        Ok(Listener {
            name: name.to_owned(),
            descriptor,
            next: Mutex::new(Some(first)),
        })
    }

    pub fn endpoint(&self) -> String {
        self.name.clone()
    }

    /// The next client. Its checks are the caller's.
    pub fn accept(&self) -> io::Result<Stream> {
        let instance = match self.next.lock().unwrap().take() {
            Some(instance) => instance,
            None => create_instance(&self.name, &self.descriptor, false)?,
        };
        let stream = Stream::new(instance.0);
        std::mem::forget(instance);
        match stream.overlapped(|h, ov| {
            // SAFETY: our pipe; `overlapped` waits for the operation.
            unsafe { ConnectNamedPipe(h, ov) }
        }) {
            Ok(_) => {}
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_CONNECTED as i32) => {}
            Err(e) => return Err(e),
        }
        // The next instance before this one is handed over.
        *self.next.lock().unwrap() = Some(create_instance(&self.name, &self.descriptor, false)?);
        Ok(stream)
    }
}

fn create_instance(name: &str, descriptor: &Descriptor, first: bool) -> io::Result<Owned> {
    let sa = descriptor.attributes();
    let name = wide(name);
    let mode = PIPE_ACCESS_DUPLEX
        | FILE_FLAG_OVERLAPPED
        | if first {
            FILE_FLAG_FIRST_PIPE_INSTANCE
        } else {
            0
        };
    // SAFETY: valid arguments; the handle is owned by the result.
    let handle = unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            mode,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            PIPE_UNLIMITED_INSTANCES,
            PIPE_BUFFER,
            PIPE_BUFFER,
            0,
            &sa,
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(last_error());
    }
    Ok(Owned(handle))
}

/// Whether `name` is one of our pipes on this machine, so that a changed `endpoint.json` cannot
/// send the client, and its credentials, to a pipe on another computer.
pub fn is_our_pipe(name: &str) -> bool {
    name.strip_prefix(PIPE_PREFIX)
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// The client's end, opened at identification level only: a server posing as the daemon learns
/// who the app is, and cannot act as it.
pub fn connect(endpoint: &str) -> io::Result<Stream> {
    if !is_our_pipe(endpoint) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "not a session host's pipe",
        ));
    }
    let name = wide(endpoint);
    let deadline = Instant::now() + Duration::from_secs(5);
    let not_found_deadline = Instant::now() + Duration::from_secs(1);
    loop {
        // SAFETY: valid arguments; the handle is owned by the stream.
        let handle = unsafe {
            CreateFileW(
                name.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                std::ptr::null_mut(),
            )
        };
        if handle != INVALID_HANDLE_VALUE {
            return Ok(Stream::new(handle));
        }
        let err = last_error();
        match err.raw_os_error() {
            // Every instance is taken: wait for one.
            Some(code) if code == ERROR_PIPE_BUSY as i32 && Instant::now() < deadline => {
                // SAFETY: a NUL-terminated name.
                unsafe { WaitNamedPipeW(name.as_ptr(), 500) };
            }
            // None at all for a moment, between a client that has just gone and the next
            // instance; or no daemon, which a second says.
            Some(2) if Instant::now() < not_found_deadline => {
                std::thread::sleep(Duration::from_millis(20));
            }
            _ => return Err(err),
        }
    }
}

/// For the tests of the access checks: a client at a lower integrity level, and the pipe's
/// security as the system reports it.
#[doc(hidden)]
pub mod test_support {
    use super::*;
    use windows_sys::Win32::Security::Authorization::{
        ConvertSecurityDescriptorToStringSecurityDescriptorW, ConvertStringSidToSidW,
        GetSecurityInfo, SE_KERNEL_OBJECT,
    };
    use windows_sys::Win32::Security::{
        DuplicateTokenEx, SecurityImpersonation, SetTokenInformation, TokenImpersonation,
        DACL_SECURITY_INFORMATION, LABEL_SECURITY_INFORMATION, SID_AND_ATTRIBUTES,
        TOKEN_ADJUST_DEFAULT, TOKEN_DUPLICATE, TOKEN_IMPERSONATE,
    };
    use windows_sys::Win32::System::Threading::SetThreadToken;

    /// Try to open `endpoint` from a thread that runs at low integrity, as a sandboxed program
    /// of the same user would. The error the system gives, if any.
    pub fn connect_at_low_integrity(endpoint: &str) -> io::Result<()> {
        let endpoint = endpoint.to_owned();
        std::thread::spawn(move || -> io::Result<()> {
            let mut token = std::ptr::null_mut();
            // SAFETY: our own token; every handle below is closed by `Owned`.
            if unsafe {
                OpenProcessToken(
                    GetCurrentProcess(),
                    TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT | TOKEN_IMPERSONATE,
                    &mut token,
                )
            } == 0
            {
                return Err(last_error());
            }
            let token = Owned(token);
            let mut low = std::ptr::null_mut();
            // SAFETY: valid arguments.
            if unsafe {
                DuplicateTokenEx(
                    token.0,
                    0x0200_0000, // MAXIMUM_ALLOWED
                    std::ptr::null(),
                    SecurityImpersonation,
                    TokenImpersonation,
                    &mut low,
                )
            } == 0
            {
                return Err(last_error());
            }
            let low = Owned(low);
            let mut sid: PSID = std::ptr::null_mut();
            let text = wide("S-1-16-4096");
            // SAFETY: freed below.
            if unsafe { ConvertStringSidToSidW(text.as_ptr(), &mut sid) } == 0 {
                return Err(last_error());
            }
            let label = TOKEN_MANDATORY_LABEL {
                Label: SID_AND_ATTRIBUTES {
                    Sid: sid,
                    Attributes: 0x20, // SE_GROUP_INTEGRITY
                },
            };
            // SAFETY: a TOKEN_MANDATORY_LABEL of the size given.
            let set = unsafe {
                SetTokenInformation(
                    low.0,
                    TokenIntegrityLevel,
                    (&label as *const TOKEN_MANDATORY_LABEL).cast(),
                    std::mem::size_of::<TOKEN_MANDATORY_LABEL>() as u32,
                )
            };
            // SAFETY: allocated by ConvertStringSidToSidW.
            unsafe { LocalFree(sid) };
            if set == 0 {
                return Err(last_error());
            }
            // SAFETY: this thread only, reverted before it ends.
            if unsafe { SetThreadToken(std::ptr::null(), low.0) } == 0 {
                return Err(last_error());
            }
            let result = connect(&endpoint).map(drop);
            // SAFETY: no arguments.
            unsafe { RevertToSelf() };
            result
        })
        .join()
        .expect("the low-integrity thread")
    }

    /// The DACL and label of the pipe a stream is on, in SDDL.
    pub fn pipe_security(stream: &Stream) -> io::Result<String> {
        let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        let err = stream.with_handle(|pipe| {
            // SAFETY: our handle, held; the descriptor is freed below.
            Ok(unsafe {
                GetSecurityInfo(
                    pipe,
                    SE_KERNEL_OBJECT,
                    DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    &mut sd,
                )
            })
        })?;
        if err != 0 {
            return Err(io::Error::from_raw_os_error(err as i32));
        }
        let mut text: *mut u16 = std::ptr::null_mut();
        // SAFETY: a valid descriptor; both allocations freed below.
        let ok = unsafe {
            ConvertSecurityDescriptorToStringSecurityDescriptorW(
                sd,
                SDDL_REVISION_1,
                DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION,
                &mut text,
                std::ptr::null_mut(),
            )
        };
        let result = if ok == 0 {
            Err(last_error())
        } else {
            // SAFETY: a NUL-terminated string the call allocated.
            let s = unsafe {
                let len = (0..).take_while(|&i| *text.add(i) != 0).count();
                String::from_utf16_lossy(std::slice::from_raw_parts(text, len))
            };
            // SAFETY: allocated by the call above.
            unsafe { LocalFree(text.cast()) };
            Ok(s)
        };
        // SAFETY: allocated by GetSecurityInfo.
        unsafe { LocalFree(sd) };
        result
    }

    /// Make a pipe with the given SDDL, for a test that the client refuses one that is not ours.
    pub fn listener_named(name: &str, sddl: &str) -> io::Result<Listener> {
        Listener::bind_named(name, sddl)
    }

    /// A SID in SDDL, which may be an alias such as `LA`, as `S-1-…`.
    pub fn resolve_sid(text: &str) -> io::Result<String> {
        let mut sid: PSID = std::ptr::null_mut();
        let wide_text = wide(text);
        // SAFETY: freed below.
        if unsafe { ConvertStringSidToSidW(wide_text.as_ptr(), &mut sid) } == 0 {
            return Err(last_error());
        }
        let result = sid_string(sid);
        // SAFETY: allocated by ConvertStringSidToSidW.
        unsafe { LocalFree(sid) };
        result
    }

    pub fn pipe_sddl_for_me() -> io::Result<String> {
        Ok(pipe_sddl(&current_identity()?))
    }
}
