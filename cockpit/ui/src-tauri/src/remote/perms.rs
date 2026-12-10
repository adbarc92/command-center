//! Files only the operator's own user may open.
//!
//! `<data>/remote/` holds Remote Control's switch and its paired devices, so it is made the user's
//! alone: on Windows a protected DACL granting the current user only, inherited by what is made
//! inside it; on macOS and Linux mode 0700, and files 0600. The certificate's key file is refused
//! when anyone else may read or change it: on Windows an allow entry for any account other than the
//! user, SYSTEM or the Administrators group (which can read every file anyway); elsewhere any group
//! or other permission bit, or another owner.

use std::path::Path;

/// Whether anyone but the operator's own user (and the system's own accounts) may read or change
/// the file or folder at `path`. An error when that cannot be told, which callers treat as "yes".
pub fn open_to_others(path: &Path) -> Result<bool, String> {
    imp::open_to_others(path)
}

/// Create `dir` (and its parents) and make it the user's alone.
pub fn make_user_only_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    imp::restrict_dir(dir)?;
    if open_to_others(dir)? {
        return Err(format!("{} is open to other users", dir.display()));
    }
    Ok(())
}

/// Write `bytes` to `path` in a user-only folder, atomically: a temp file renamed over the old one.
pub fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let dir = path.parent().ok_or("no folder")?;
    let tmp = dir.join(format!(
        ".{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("remote")
    ));
    let mut file =
        imp::create_private(&tmp).map_err(|e| format!("cannot write {}: {e}", tmp.display()))?;
    file.write_all(bytes)
        .and_then(|()| file.sync_all())
        .map_err(|e| format!("cannot write {}: {e}", tmp.display()))?;
    drop(file);
    std::fs::rename(&tmp, path).map_err(|e| format!("cannot save {}: {e}", path.display()))
}

#[cfg(unix)]
mod imp {
    use std::fs::{File, OpenOptions};
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
    use std::path::Path;

    pub fn open_to_others(path: &Path) -> Result<bool, String> {
        let meta =
            std::fs::metadata(path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
        // SAFETY: getuid cannot fail.
        let me = unsafe { libc::getuid() };
        Ok(meta.uid() != me || meta.mode() & 0o077 != 0)
    }

    pub fn restrict_dir(dir: &Path) -> Result<(), String> {
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("cannot restrict {}: {e}", dir.display()))
    }

    pub fn create_private(path: &Path) -> std::io::Result<File> {
        let _ = std::fs::remove_file(path);
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)
    }
}

#[cfg(windows)]
mod imp {
    use std::ffi::c_void;
    use std::fs::File;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::ptr::{null, null_mut};

    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, ERROR_SUCCESS, HANDLE};
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        GetNamedSecurityInfoW, SetNamedSecurityInfoW, SDDL_REVISION_1, SE_FILE_OBJECT,
    };
    use windows_sys::Win32::Security::{
        AclSizeInformation, EqualSid, GetAce, GetAclInformation, GetSecurityDescriptorDacl,
        GetTokenInformation, IsWellKnownSid, TokenUser, WinBuiltinAdministratorsSid,
        WinLocalSystemSid, ACE_HEADER, ACL, ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION,
        PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
    const ACCESS_ALLOWED_OBJECT_ACE_TYPE: u8 = 5;
    const ACCESS_ALLOWED_CALLBACK_ACE_TYPE: u8 = 9;
    const ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE: u8 = 11;
    const INHERIT_ONLY_ACE: u8 = 0x08;
    /// Reading the content, writing or appending it, changing who may, deleting, or every right.
    const READ_OR_CHANGE: u32 = 0x0000_0001 // FILE_READ_DATA
        | 0x0000_0002 // FILE_WRITE_DATA
        | 0x0000_0004 // FILE_APPEND_DATA
        | 0x0001_0000 // DELETE
        | 0x0004_0000 // WRITE_DAC
        | 0x0008_0000 // WRITE_OWNER
        | 0x1000_0000 // GENERIC_ALL
        | 0x4000_0000 // GENERIC_WRITE
        | 0x8000_0000; // GENERIC_READ

    /// The `ACCESS_ALLOWED_ACE` layout: header, mask, then the SID.
    #[repr(C)]
    struct AllowedAce {
        header: ACE_HEADER,
        mask: u32,
        sid_start: u32,
    }

    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain(Some(0)).collect()
    }

    /// The current process's user SID, as a buffer holding a `TOKEN_USER`.
    struct UserSid(Vec<u8>);

    impl UserSid {
        fn current() -> Result<Self, String> {
            // SAFETY: plain Win32 calls with buffers sized as asked; the handle is closed.
            unsafe {
                let mut token: HANDLE = null_mut();
                if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                    return Err("cannot open this process's token".into());
                }
                let mut len = 0u32;
                GetTokenInformation(token, TokenUser, null_mut(), 0, &mut len);
                let mut buf = vec![0u8; len as usize];
                let ok =
                    GetTokenInformation(token, TokenUser, buf.as_mut_ptr().cast(), len, &mut len);
                CloseHandle(token);
                if ok == 0 {
                    return Err("cannot read this process's user".into());
                }
                Ok(UserSid(buf))
            }
        }

        fn sid(&self) -> *mut c_void {
            // SAFETY: the buffer holds a TOKEN_USER filled by GetTokenInformation.
            unsafe { (*(self.0.as_ptr() as *const TOKEN_USER)).User.Sid }
        }

        fn string(&self) -> Result<String, String> {
            // SAFETY: the SID is valid; the string is freed with LocalFree.
            unsafe {
                let mut out: *mut u16 = null_mut();
                if ConvertSidToStringSidW(self.sid(), &mut out) == 0 {
                    return Err("cannot name this process's user".into());
                }
                let mut len = 0;
                while *out.add(len) != 0 {
                    len += 1;
                }
                let s = String::from_utf16_lossy(std::slice::from_raw_parts(out, len));
                LocalFree(out.cast());
                Ok(s)
            }
        }
    }

    pub fn open_to_others(path: &Path) -> Result<bool, String> {
        let me = UserSid::current()?;
        let name = wide(path);
        // SAFETY: the descriptor GetNamedSecurityInfoW allocates is freed with LocalFree; the DACL
        // and ACEs read from it are not used after that.
        unsafe {
            let mut dacl: *mut ACL = null_mut();
            let mut sd: PSECURITY_DESCRIPTOR = null_mut();
            let status = GetNamedSecurityInfoW(
                name.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                &mut dacl,
                null_mut(),
                &mut sd,
            );
            if status != ERROR_SUCCESS {
                return Err(format!(
                    "cannot read who may open {} ({status})",
                    path.display()
                ));
            }
            let open = dacl_open_to_others(dacl, me.sid());
            LocalFree(sd);
            Ok(open)
        }
    }

    /// # Safety
    /// `dacl` is null or a valid ACL; `me` a valid SID.
    unsafe fn dacl_open_to_others(dacl: *mut ACL, me: *mut c_void) -> bool {
        if dacl.is_null() {
            // A null DACL lets everyone in.
            return true;
        }
        let mut info: ACL_SIZE_INFORMATION = std::mem::zeroed();
        if GetAclInformation(
            dacl,
            (&mut info as *mut ACL_SIZE_INFORMATION).cast(),
            std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
            AclSizeInformation,
        ) == 0
        {
            return true;
        }
        for i in 0..info.AceCount {
            let mut ace: *mut c_void = null_mut();
            if GetAce(dacl, i, &mut ace) == 0 {
                return true;
            }
            let header = &*(ace as *const ACE_HEADER);
            if header.AceFlags & INHERIT_ONLY_ACE != 0 {
                continue;
            }
            match header.AceType {
                ACCESS_ALLOWED_ACE_TYPE => {
                    let allowed = &*(ace as *const AllowedAce);
                    if allowed.mask & READ_OR_CHANGE == 0 {
                        continue;
                    }
                    let sid = (&allowed.sid_start as *const u32) as *mut c_void;
                    let trusted = EqualSid(sid, me) != 0
                        || IsWellKnownSid(sid, WinLocalSystemSid) != 0
                        || IsWellKnownSid(sid, WinBuiltinAdministratorsSid) != 0;
                    if !trusted {
                        return true;
                    }
                }
                // Allow entries this check does not read: assume the worst.
                ACCESS_ALLOWED_OBJECT_ACE_TYPE
                | ACCESS_ALLOWED_CALLBACK_ACE_TYPE
                | ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE => return true,
                // Deny, audit and label entries grant nothing.
                _ => {}
            }
        }
        false
    }

    /// Replace `path`'s DACL with one given by SDDL, protected from inheritance.
    pub(super) fn set_dacl(path: &Path, sddl: &str) -> Result<(), String> {
        let name = wide(path);
        let sddl: Vec<u16> = sddl.encode_utf16().chain(Some(0)).collect();
        // SAFETY: the descriptor is allocated by Windows and freed with LocalFree; the DACL
        // pointer is into it and used before that.
        unsafe {
            let mut sd: PSECURITY_DESCRIPTOR = null_mut();
            if ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                null_mut(),
            ) == 0
            {
                return Err("cannot build the folder's access list".into());
            }
            let mut present = 0;
            let mut defaulted = 0;
            let mut dacl: *mut ACL = null_mut();
            GetSecurityDescriptorDacl(sd, &mut present, &mut dacl, &mut defaulted);
            let status = SetNamedSecurityInfoW(
                name.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                dacl,
                null(),
            );
            LocalFree(sd);
            if status != ERROR_SUCCESS {
                return Err(format!("cannot restrict {} ({status})", path.display()));
            }
        }
        Ok(())
    }

    pub fn restrict_dir(dir: &Path) -> Result<(), String> {
        let me = UserSid::current()?.string()?;
        // Full access for the user alone, inherited by files and folders made inside.
        set_dacl(dir, &format!("D:P(A;OICI;FA;;;{me})"))
    }

    #[cfg(test)]
    pub(super) fn restrict_file(path: &Path) -> Result<(), String> {
        let me = UserSid::current()?.string()?;
        set_dacl(path, &format!("D:P(A;;FA;;;{me})"))
    }

    pub fn create_private(path: &Path) -> std::io::Result<File> {
        // Inside a restricted folder, a new file inherits the folder's user-only DACL.
        let _ = std::fs::remove_file(path);
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
    }
}

#[cfg(test)]
pub(crate) fn tmp_dir(tag: &str) -> std::path::PathBuf {
    use std::sync::atomic::{AtomicU32, Ordering};
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    let d = std::env::temp_dir().join(format!("cc-remote-{tag}-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_user_only_folder_is_closed_to_others_and_so_are_its_files() {
        let dir = tmp_dir("perms").join("remote");
        make_user_only_dir(&dir).unwrap();
        assert!(!open_to_others(&dir).unwrap());
        let file = dir.join("devices.json");
        write_private(&file, b"[]").unwrap();
        assert!(!open_to_others(&file).unwrap());
        write_private(&file, b"[1]").unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"[1]");
    }

    /// A key file anyone else can read is refused.
    #[test]
    fn a_file_others_can_read_is_seen() {
        let dir = tmp_dir("perms-open");
        let file = dir.join("key.pem");
        std::fs::write(&file, b"secret").unwrap();
        open_up(&file);
        assert!(open_to_others(&file).unwrap());
        close_up(&dir, &file);
        assert!(!open_to_others(&file).unwrap());
    }

    #[cfg(unix)]
    fn open_up(file: &Path) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o644)).unwrap();
    }

    #[cfg(unix)]
    fn close_up(_dir: &Path, file: &Path) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600)).unwrap();
    }

    #[cfg(windows)]
    fn open_up(file: &Path) {
        // Everyone (WD) may read.
        imp::set_dacl(file, "D:P(A;;FR;;;WD)(A;;FA;;;SY)").unwrap();
    }

    #[cfg(windows)]
    fn close_up(_dir: &Path, file: &Path) {
        imp::restrict_file(file).unwrap();
    }
}
