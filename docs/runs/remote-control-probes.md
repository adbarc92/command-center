# Remote Control: probes before R-build (2026-12-06)

**Status:** results; the spec's design questions stay decided by decision 0012
([`0012-security-designs-approved-2026-12-06.md`](../decisions/0012-security-designs-approved-2026-12-06.md)).
These are the "Probes first" of [`remote-control-design.md`](../superpowers/specs/remote-control-design.md)
(Tests, line 508), run on one Windows 11 desk (build 26300) with Claude Code CLI 2.1.337 and Agent SDK 0.3.336, the
versions the spec cites. Every probe that needs no phone, no tailnet and no owner was run; the rest are listed at
the end with exactly what to do. Scratch work lived in `<tmp>/vantage-lanes/r-probe`; nothing in the operator's
settings or memory files was changed (checked by hash where a probe could have written).

| # | Probe | Result | For the spec |
|---|---|---|---|
| 1 | WebView2 timers while the window is hidden | They keep running on time, hidden (6 min) or minimised (6.7 min): 1 s ticks 975–1016 ms apart, no drift; the page never learns it is hidden | Holds on Windows; R-build must hide the window, not the webview. Side finding: `document.hidden` stays `false` in the tray |
| 2 | `disableRemoteControl` from the host vs the operator's `remoteControlAtStartup` | The host's setting wins: Remote Control is reported unavailable and an enable request is refused. Also: on the SDK path the CLI never starts Remote Control by itself | Holds; the "refuse keyed profiles" fallback is not needed for chats |
| 3 | Leading `!` or `#` through the Agent SDK | Neither is run nor saved: both reach the model as plain text | The refusal of a leading `!` or `#` can be lifted, as the spec allows |
| 4 | Desk idle time and screen lock on Windows | Both readable from the user's session with plain Win32 calls; the locked state itself not yet observed | Holds for Windows; macOS and Linux APIs listed, not run |
| 5 | The rest of the list | Need a phone, a tailnet or the owner | Steps below |

## 1. Do WebView2's timers keep running while the window is hidden in the tray?

**What was run.** A throwaway Tauri app on the tauri version Vantage pins (`=2.11.2`, wry 0.55.1, the desk's
installed WebView2 runtime), with a 320×200 window. Its page runs three timers: a 1 s `setInterval`, a chained
1 s `setTimeout` (the shape Chromium's intensive throttling targets after 5 minutes hidden), and a 30 s
`setInterval` (the spec's "publish the list at least every 30 seconds"). Each tick calls a Tauri command that
logs it with Rust's clock, with the page's `document.visibilityState`. Rust shows the window for 15 s, then calls
`window.hide()` (what Vantage's close-to-tray does, `tray.rs:123`) for 6 minutes, then shows it for 15 s and
exits. A runner started it, waited, and killed any leftover process in a `finally`.

| Phase | 1 s interval | Chained 1 s timeout | 30 s interval | `visibilityState` |
|---|---|---|---|---|
| Shown, 15 s | 14 ticks, gaps 988–1016 ms | 14 ticks, 1006–1017 ms | — | `visible` |
| **Hidden, 360 s** | **360 ticks in 359 s, gaps 975–1016 ms (median 1000)** | **357 ticks in 360 s, 1001–1021 ms** | **12 ticks, 29 985–30 013 ms** | **`visible` throughout; no `visibilitychange` event** |
| Shown again, 15 s | 15 ticks, 988–1010 ms | 15 ticks, 1002–1019 ms | — | `visible` |

A second run **minimised** the window instead (`window.minimize()`, what Vantage does where it has no tray,
`tray.rs:253`) for 400 s: the same picture, 400 ticks of the 1 s interval in 399 s (gaps 984–1015 ms), 396
chained ticks with none over 1021 ms, the 30 s interval within 21 ms, and `visibilityState` `visible` throughout.
Chromium's intensive throttling (chained timers run once a minute after 5 minutes hidden) would have shown in
the chained column of both runs, which lasted past 5 minutes, and did not. Its basic throttling (timers aligned
to 1 s) would not show at a 1 s period, but it applies only to a hidden page, and the page never was.

**Why.** Tauri's `window.hide()` hides the native window only (`tauri-runtime-wry` 2.11.2 sends
`WindowMessage::Hide` to the tao window); it does not call the WebView2 controller's `IsVisible(false)`, which
wry does only for a webview's own `hide()`. So Chromium inside WebView2 is never told the page is hidden, and
neither background nor intensive throttling starts.

**What it means.**

- **The spec holds on Windows:** a window hidden to the tray keeps the webview's timers on time, so the
  webview's published list stays fresh and the "older than a minute" fallback should not trigger in normal use.
  The fallback is still needed for WebKit and WebKitGTK (not run here) and for a webview that is stopped.
- **R-build must keep hiding the window, not the webview** (`Window::hide`, not `Webview::hide`), or this stops
  being true.
- **A side finding for the desktop UI, outside this spec:** because `document.hidden` stays `false` while the
  window is in the tray, code that relies on it treats a hidden-to-tray window as on screen (from reading the
  code, not run). `Conversation.svelte` `isRead()` (`:783`) counts new text in the front chat as read while the window is in the tray, and
  `store.svelte.ts` (`:1184-1186`, `:1241`) keeps its clock ticking and never re-looks for handoffs on reopening.
  Worth a check against C8's "if the operator cannot see it" and the phone's unread marks; not changed here.

## 2. Does `settings: {disableRemoteControl: true}` from the host beat the operator's `remoteControlAtStartup`?

**What was run.** A Node script driving the installed `claude.exe` through the SDK's `query()` the way
`agent-host/src/channel.ts` does (streaming input, `settingSources: ['user','project','local']`,
`pathToClaudeCodeExecutable`), with no user message, so no model call. Per case it read the CLI's initialize
answer (`q.initializationResult()`), waited 8 s, and read the CLI's `--debug-file` for bridge lines. Where the
host's setting should block, it also called `q.enableRemoteControl(true)`, the SDK method that sends the
`remote_control` control request (in the SDK's code, not in `sdk.d.ts`). A scratch `CLAUDE_CONFIG_DIR` stood in
for the operator's user settings; the "real" cases used the real config directory read-only, whose user
settings on this desk already set `remoteControlAtStartup: true`. Enabling was never called without the block,
so no Remote Control session was registered on the owner's account.

| Case | `remote_control_auto_enable` | `remote_control_available` | `enableRemoteControl(true)` | Bridge in debug log |
|---|---|---|---|---|
| user settings `remoteControlAtStartup: true` (scratch) | true | true | not called | none |
| same + host `settings: {disableRemoteControl: true}` | true | **false** | **refused**: "Remote Control is disabled by your organization's policy (managed setting `disableRemoteControl`)." | `[bridge:sdk] State change: failed` |
| local (repo) settings `remoteControlAtStartup: true` | false | true | not called | "repo-scoped settings cannot enable Remote Control; set it at user scope" |
| same + host `disableRemoteControl` | false | false | refused, same text | failed |
| host `settings: {remoteControlAtStartup: true}` | true | true | not called | none |
| real config, signed in (user setting on) | true | true | not called | none |
| real config + host `disableRemoteControl` | true | **false** | **refused**, same text | failed |

Terminal path, signed out, scratch config: `claude remote-control --settings off.json` (the file holding
`{"disableRemoteControl":true}`) exits with the same refusal; without `--settings` it gets as far as "You must be
logged in to use Remote Control", so the refusal comes from the setting. `claude --settings off.json
remote-control` is refused outright ("`--settings` before `remote-control` is not carried over to the sessions
Remote Control starts"). `claude --settings off.json --remote-control` could not be tested headless: it stops at
the folder-trust prompt, which needs a terminal.

**What it means.**

- **The spec's design holds:** a keyed chat opened with `settings: { disableRemoteControl: true }` cannot have
  Remote Control turned on, whatever the operator's settings say. The spec's fallback ("if it does not, keyed
  profiles are refused while `remoteControlAtStartup` is set") is not needed for chats.
- **The risk is smaller than the spec assumes, today.** On the SDK path the CLI does not start Remote Control
  from `remoteControlAtStartup`; it only reports `remote_control_auto_enable: true` to the host, for hosts that
  mirror the terminal's behaviour, and the SDK library never acts on it (no reference to it in the SDK's
  JavaScript). Only a host calling `enableRemoteControl` starts it, and Vantage's agent-host never does. So even
  with the owner's setting on, today's Vantage chats are not reachable through Claude's Remote Control. Keeping
  `disableRemoteControl` on keyed chats is still right: it costs nothing and holds if a later CLI starts the
  bridge itself.
- **Repo settings cannot turn it on** (project and local `remoteControlAtStartup: true` are ignored), so a cloned
  repository cannot enable Remote Control on a keyed chat; only user, host (`--settings`) and policy settings can.
- **For keyed terminals** `--settings` with `disableRemoteControl` blocks `claude remote-control`; the
  interactive auto-start case is listed for the owner below. The refusal text says "your organization's policy"
  even though it came from Vantage's profile, so a keyed terminal profile should say in Vantage's own words that
  Remote Control is off for keyed sessions.

## 3. Is text starting with `!` or `#`, sent through the Agent SDK, run or saved?

**What was run.** The same SDK setup as `channel.ts`, in a scratch git repository, with every tool request
denied by `canUseTool` (and recorded). Two messages: `!echo PROBE-MARKER > marker.txt`, then
`# probe note PROBE-NOTE-7731`. After each it checked for `marker.txt`, `CLAUDE.md`, `CLAUDE.local.md`,
`.claude/CLAUDE.md`, the user `CLAUDE.md` (by hash) and the project's auto-memory folder, and read the
transcript. Run twice: signed out (a scratch `CLAUDE_CONFIG_DIR`, so the CLI cannot reach the model and anything
that happens is the CLI's own doing), then signed in on `haiku` (cost about $0.013).

| Run | `!echo PROBE-MARKER > marker.txt` | `# probe note PROBE-NOTE-7731` | Transcript |
|---|---|---|---|
| Signed out | No `marker.txt`; the turn failed with "Not logged in · Please run /login" | Nothing written; same failure | Both stored as the plain strings sent |
| Signed in, `haiku` | No `marker.txt`. The model read it as a request and asked to run `Bash` (`echo PROBE-MARKER > marker.txt && cat marker.txt`), a normal permission card, which the probe denied | Model replied "Noted: …"; no `CLAUDE.md` or memory file written, user `CLAUDE.md` hash unchanged | Both plain strings |

**What it means.** On the SDK path the CLI has no `!` shell mode and no `#` memory mode: both prefixes reach
the model as text. The spec's condition for lifting the refusal ("if not, the refusal can be lifted") is met for
CLI 2.1.337. What remains is what any text can do: the model may act on `!cmd` as a request to run it, which in
`default`, `plan` or `acceptEdits` mode is a card (`acceptEdits` lets file edits through, not commands), and in
`auto` mode may run with no card. The spec already covers that with the re-check on every text to `auto` and
`acceptEdits` chats, so lifting the refusal adds no new path. The
signed-out run makes no model call, so R-build can keep it as a cheap check to rerun when the CLI is upgraded.

## 4. Reading the desk's idle time and screen lock

**What was run (Windows).** A PowerShell script calling Win32 through `Add-Type`, the same calls Rust would
make through `windows-sys`, run in the user's session (session 1, the console session), then left polling every
10 s for 30 minutes while the desk was unattended.

```powershell
GetLastInputInfo(ref info); idleMs = GetTickCount() - info.dwTime               # user32 / kernel32
WTSQuerySessionInformationW(0, sessionId, WTSSessionInfoEx, ...)                 # SessionFlags at offset 16
OpenInputDesktop(0, false, DESKTOP_READOBJECTS) + GetUserObjectInformationW(UOI_NAME)
```

<details><summary>The probe script (save as <code>idle-lock.ps1</code>; arguments: polls, seconds between)</summary>

```powershell
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class P {
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO p);
  [DllImport("kernel32.dll")] public static extern uint GetTickCount();
  [DllImport("user32.dll", SetLastError=true)] public static extern IntPtr OpenInputDesktop(uint f, bool inh, uint acc);
  [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern bool GetUserObjectInformationW(IntPtr h, int idx, System.Text.StringBuilder buf, int len, out int need);
  [DllImport("kernel32.dll")] public static extern bool ProcessIdToSessionId(uint pid, out uint sid);
  [DllImport("wtsapi32.dll", SetLastError=true)] public static extern bool WTSQuerySessionInformationW(IntPtr srv, uint sid, int cls, out IntPtr buf, out uint bytes);
  [DllImport("wtsapi32.dll")] public static extern void WTSFreeMemory(IntPtr p);
  public static uint IdleMs() { var i = new LASTINPUTINFO(); i.cbSize = (uint)Marshal.SizeOf(i); GetLastInputInfo(ref i); return unchecked(GetTickCount() - i.dwTime); }
  public static int SessionFlags(uint sid) { IntPtr b; uint n;  // WTSSessionInfoEx = 25; SessionFlags at offset 16
    if (!WTSQuerySessionInformationW(IntPtr.Zero, sid, 25, out b, out n)) return -1000 - Marshal.GetLastWin32Error();
    int f = Marshal.ReadInt32(b, 16); WTSFreeMemory(b); return f; }
}
'@
$sid = 0; [void][P]::ProcessIdToSessionId([uint32]$PID, [ref]$sid)
for ($k = 0; $k -lt [int]($args[0] ?? 5); $k++) {
  $d = [P]::OpenInputDesktop(0, $false, 1); $name = 'FAILED'
  if ($d -ne [IntPtr]::Zero) { $sb = New-Object Text.StringBuilder 64; $need = 0; [void][P]::GetUserObjectInformationW($d, 2, $sb, 128, [ref]$need); $name = "$sb"; [void][P]::CloseDesktop($d) }
  "$(Get-Date -Format HH:mm:ss) idle_ms=$([P]::IdleMs()) wtsFlags=$([P]::SessionFlags($sid)) inputDesktop=$name logonui=$([bool](Get-Process LogonUI -ea 0))"
  Start-Sleep -Seconds ([int]($args[1] ?? 2))
}
```

</details>

**Result.** Idle time read correctly and grew steadily (first reading 1 546 531 ms, about 26 minutes, with
the desk unattended). Lock state read as unlocked by both signals: `SessionFlags = 1`
(`WTS_SESSIONSTATE_UNLOCK`) and the input desktop opened as `Default`, with no `LogonUI.exe` running. Polled every 10 s for 19 minutes (116 readings), idle rose without a reset
from 27.5 to 46.8 minutes, including while the probe-1 window appeared and hid (a window appearing is not
input). The desk never locked by itself in those 47 idle minutes, so **the locked readings were not observed**
(locking the owner's screen was not done); that step is in the list under 5. On a desk like this one, which does
not lock when left, push rests on the idle half of the rule.

**What it means.** The spec's Windows plan holds, with these details for R-build:

- Idle: `GetLastInputInfo` minus `GetTickCount`, both 32-bit, so subtract with wrapping (the tick count wraps
  after 49.7 days). It counts keyboard and mouse only: a video playing does not keep the desk "active".
- Lock, polled: `WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, session, WTSSessionInfoEx)`,
  `WTSINFOEX_LEVEL1_W.SessionFlags`: 0 locked, 1 unlocked, -1 unknown (Microsoft documents the two as swapped on
  Windows 7 and Server 2008 R2 only). The field is at offset 16, not 8: the union is 8-byte aligned (the first
  run of this probe read the wrong offset and got 0). Treat -1 as "not locked" and rely on idle.
- Lock, pushed: `WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION)` delivers `WM_WTSSESSION_CHANGE`
  with `WTS_SESSION_LOCK` / `WTS_SESSION_UNLOCK` to a window, which a hidden or message-only window still gets.
  Polling every few seconds is enough for a 2-minute push rule, so the poll alone will do for the first build.
- `OpenInputDesktop` is a fallback only (it fails or names `Winlogon` while the secure desktop is up).
- `windows-sys` features R-build adds: `Win32_UI_Input_KeyboardAndMouse`, `Win32_System_RemoteDesktop`,
  `Win32_System_SystemInformation`.

**macOS and Linux (researched, not run here).**

| OS | Idle | Lock |
|---|---|---|
| macOS | `CGEventSourceSecondsSinceLastEventType(kCGEventSourceStateCombinedSessionState, kCGAnyInputEventType)` (CoreGraphics); or IOKit `IOHIDSystem`'s `HIDIdleTime` (nanoseconds) | `CGSessionCopyCurrentDictionary()` key `CGSSessionScreenIsLocked` (not formally documented, widely used); distributed notifications `com.apple.screenIsLocked` / `com.apple.screenIsUnlocked` |
| Linux, X11 | `XScreenSaverQueryInfo` (libXss), `idle` in ms | systemd-logind session property `LockedHint` over D-Bus (`org.freedesktop.login1`), set by GNOME and KDE; or `org.freedesktop.ScreenSaver.GetActive` |
| Linux, Wayland | No general query: GNOME `org.gnome.Mutter.IdleMonitor.GetIdletime` (D-Bus), KDE `org.freedesktop.ScreenSaver.GetSessionIdleTime`; the `ext-idle-notify-v1` protocol notifies at a threshold where the compositor supports it; logind `IdleHint`/`IdleSinceHint` where the desktop sets them | logind `LockedHint`, as on X11 |

Linux has no single idle source; R-build should take the first that answers (logind `IdleSinceHint`, then the
desktop's D-Bus call, then X11) and treat "unknown" as "idle" only when locked is known, or push on lock alone.
That is a design detail for R-build, not a change to the spec's rule.

## 5. Probes that need a phone, a tailnet or the owner

Tailscale 1.104.5 is installed on this desk but not signed in (state `NoState`), so none of the tailnet probes
could start. Each item below **needs the owner**.

| Probe | Needs | What to do | What to look for |
|---|---|---|---|
| A passkey registered against a tailnet name from `tailscale cert` | Owner, tailnet, phone | Sign this desk in to Tailscale; turn on HTTPS certificates in the admin console (DNS page); run `tailscale cert <machine>.<tailnet>.ts.net`; serve a one-page WebAuthn test (R-build can supply it) on that name with the issued files; open it on the phone over the tailnet; register a passkey with user verification, then sign in with it | The phone treats the page as a secure context; registration and sign-in succeed; the authenticator data's BE/BS flags (synced or not) are what the spec expects for that phone |
| How Tailscale Funnel's and `serve`'s connections appear to the listener | Owner, tailnet | With a listener on the tailnet address logging each connection's source address, run `tailscale serve` and then `tailscale funnel` in front of it, and connect through each from the phone (Funnel from mobile data, off the tailnet) | Whether proxied connections arrive from the desk's own addresses (127.0.0.1 or its own tailnet IP), which the spec's "refuse the desk's own addresses" rule assumes |
| Web Push to an iPhone PWA | Owner, iPhone | Open the test page from the probe above in Safari, Add to Home Screen, open it from the home screen, allow notifications, send one VAPID push from the desk | The notification arrives on the lock screen; it does not arrive when the page is open only in a Safari tab |
| Web Push to an Android browser | Owner, Android phone | Same page in Chrome on Android (installed as a PWA and in a tab) | Arrives in both cases; note which push host the subscription names (for the spec's allowed-hosts list) |
| A Vantage terminal profile with `--remote-control` (question 2) | Owner, Claude account, phone | Start a Claude terminal in a scratch folder with `--remote-control`; open claude.ai/code or the Claude app | The session appears; what the phone can do; whether the phone app notifies when the session waits |
| Whether an SDK-hosted chat can turn Claude's Remote Control on | Owner, phone | Not run here: it would register a session on the owner's account. Probe 2 showed it starts only when the host calls `enableRemoteControl(true)`; a run would call it on an unkeyed scratch chat, check the phone, then call `enableRemoteControl(false)` | The session appears on the phone; it disappears after the disable call |
| Who answers a card when both Vantage's `canUseTool` and the phone can | Owner, phone | Continue the run above: ask the scratch chat to run a harmless command and watch both screens | Whether the phone shows the card at all, whether Vantage's card is withdrawn when the phone answers, and which answer counts |
| Interactive auto-start blocked by `--settings` (keyed terminals) | Owner, a terminal | In a trusted scratch folder, with `remoteControlAtStartup: true` in user settings (as now), run `claude --settings "{\"disableRemoteControl\":true}"` and then `/remote-control` | No Remote Control indicator at start; `/remote-control` is refused |
| The screen-lock reading while locked | Owner, 1 minute | Save the script under probe 4 and run `pwsh -File idle-lock.ps1 12 5 > lock.log`, press Win+L within 10 s, wait 30 s, unlock, read `lock.log` | While locked: `wtsFlags=0`, and `inputDesktop=FAILED` or `Winlogon`, `logonui=True`; after unlocking, `1` and `Default` |
| Timers in WebKit (macOS) and WebKitGTK (Linux) | A Mac; Linux (WSL can run WebKitGTK under WSLg, per decision 0012's O2d) | Build the probe-1 app there and run it the same way | Same table as probe 1 |

## Housekeeping

Every process these probes started has ended, checked by process list after the last run: the timer app exited
by itself both times (exit code 0) and the runner's `finally` ended the WebView2 children still closing; the SDK
runs closed their `claude` children; the idle watcher was stopped. Model use: two `haiku` turns, about $0.013.
The probe scripts stayed in the scratch folder; only the idle/lock script is kept, above, for the owner's step.
