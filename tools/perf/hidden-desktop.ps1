# Runs a program on a desktop of its own, which is never shown: its windows appear nowhere and cannot take the focus.
# Dot-source it, then:  $p = Start-Hidden -Exe C:\x\app.exe -WorkingDirectory C:\y [-Arguments '...']
# Environment variables set in this process are inherited. Windows of it are found with Get-HiddenWindows.
# The desktop lives as long as this process, or a program on it, does.
if (-not ('HiddenDesktop.Native' -as [type])) {
  Add-Type -Namespace HiddenDesktop -Name Native -MemberDefinition @'
[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
public struct STARTUPINFO { public int cb; public string lpReserved; public string lpDesktop; public string lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
[StructLayout(LayoutKind.Sequential)]
public struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
[DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
public static extern IntPtr CreateDesktopW(string name, IntPtr device, IntPtr devmode, int flags, uint access, IntPtr sa);
[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
public static extern bool CreateProcessW(string app, System.Text.StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
[DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool PostMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l);
public delegate bool EnumProc(IntPtr h, IntPtr l);
[DllImport("user32.dll", SetLastError = true)] public static extern bool EnumDesktopWindows(IntPtr desk, EnumProc cb, IntPtr l);
public static System.Collections.Generic.List<IntPtr> WindowsOf(IntPtr desk, uint pid) {
  var r = new System.Collections.Generic.List<IntPtr>();
  EnumDesktopWindows(desk, (h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p == pid) r.Add(h); return true; }, IntPtr.Zero);
  return r;
}
'@
}
if (-not $script:HiddenDesk) {
  $script:HiddenDeskName = "hidden-test-$PID"
  $script:HiddenDesk = [HiddenDesktop.Native]::CreateDesktopW($script:HiddenDeskName, [IntPtr]::Zero, [IntPtr]::Zero, 0, 0x10000000, [IntPtr]::Zero)
  if ($script:HiddenDesk -eq [IntPtr]::Zero) { throw "no desktop: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
}
function Start-Hidden([string]$Exe, [string]$WorkingDirectory, [string]$Arguments = '') {
  $si = New-Object HiddenDesktop.Native+STARTUPINFO
  $si.cb = [Runtime.InteropServices.Marshal]::SizeOf($si)
  $si.lpDesktop = "winsta0\$script:HiddenDeskName"
  $pi = New-Object HiddenDesktop.Native+PROCESS_INFORMATION
  $cmd = [Text.StringBuilder]::new(('"{0}" {1}' -f $Exe, $Arguments).Trim())
  if (-not [HiddenDesktop.Native]::CreateProcessW($Exe, $cmd, [IntPtr]::Zero, [IntPtr]::Zero, $false, 0, [IntPtr]::Zero, $WorkingDirectory, [ref]$si, [ref]$pi)) { throw "not started: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
  [void][HiddenDesktop.Native]::CloseHandle($pi.hThread); [void][HiddenDesktop.Native]::CloseHandle($pi.hProcess)
  Get-Process -Id $pi.dwProcessId
}
# The windows of a process on the hidden desktop: handle, title, visible. WM_CLOSE: [HiddenDesktop.Native]::PostMessageW($h, 0x10, 0, 0)
function Get-HiddenWindows([int]$ProcessId) {
  foreach ($h in [HiddenDesktop.Native]::WindowsOf($script:HiddenDesk, [uint32]$ProcessId)) {
    $s = [Text.StringBuilder]::new(256); [void][HiddenDesktop.Native]::GetWindowText($h, $s, 256)
    [pscustomobject]@{ Handle = $h; Title = "$s"; Visible = [HiddenDesktop.Native]::IsWindowVisible($h) }
  }
}
function Get-ForegroundPid { $p = [uint32]0; [void][HiddenDesktop.Native]::GetWindowThreadProcessId([HiddenDesktop.Native]::GetForegroundWindow(), [ref]$p); $p }
