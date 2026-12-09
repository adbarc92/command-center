# Verification of #163 (read-while-hidden fix) on Windows (2026-12-08)

- **Commit tested:** `c1cda36` (`main`)
- **Build:** debug test copy (`--no-bundle`, identifier `com.vantage.chattest`, embedded `dist/`)
- **Environment:** Windows 11, WebView2, driven over CDP on a dedicated Win32 hidden desktop (`tools/perf/hidden-desktop.ps1`) against a scratch `CLAUDE_CONFIG_DIR` (never touching the daily copy or real settings)
- **Spinoff brief:** `docs/handoffs/spinoff-verify-hidden-window-fix.md`
- **Verdict:** **PASS** on Windows (all 3 cases verified, 0 defects found, 0 orphaned processes after cleanup). **macOS / Linux:** not run.

## Results

| # | Case | What was driven | Observed on Windows + WebView2 | Result |
|---|---|---|---|---|
| 1 | Hide to tray & show | Spawned a live scratch PTY and posted `WM_CLOSE` (`0x0010`) to the main HWND to trigger `tray.rs` `on_window_event` (`window.hide(); tell_page(app)` -> no-taskbar restore via `show_main_window`), plus `ShowWindow(SW_HIDE)` / `ShowWindow(SW_SHOW)` checking `window_is_shown`. | `WM_CLOSE` emitted `window-shown: false` then `window-shown: true` (7 ms later on the hidden desktop because there is no taskbar for the tray icon, as designed); `SW_HIDE` -> `window_is_shown() === false`; `SW_SHOW` -> `window_is_shown() === true`. `document.hidden` stayed `false` throughout. | **PASS** *(full persistent tray-hidden state with taskbar remains for human `O2b`)* |
| 2 | Minimise & restore | Posted real Windows `WM_SYSCOMMAND` `SC_MINIMIZE` (`0xF020`) and `SC_RESTORE` (`0xF120`) on the hidden desktop while a long single-turn chat was open on `FirstB summary text.`, appending `SecondB` while minimised and `ThirdB` after restore. | `SC_MINIMIZE` (`IsIconic=true`) delivered `Resized` -> `tray.rs` emitted `window-shown: false` while `document.hidden === false`. Appending `SecondB` while minimised auto-followed to the new summary (`scrollTop: 3569`, no `.below` jump pill -> `isRead() === false`). `SC_RESTORE` (`IsIconic=false`) delivered `Resized` -> `tray.rs` emitted `window-shown: true`. Appending `ThirdB` while restored kept the viewport on `SecondB` (`scrollTop: 3569`) and showed the `"Go to the summary"` pill (`isRead() === true`). | **PASS** |
| 3 | Look-back deferred when minimised within 1 s | Opened a fresh single-turn session whose `startedAtMs` preceded its first message (`begins === false`, so `"Show earlier messages"` initially rendered), minimised (`SC_MINIMIZE`) within <250 ms (inside `LOOK_BACK_MS = 1000`), waited 2.6 s minimised, then restored (`SC_RESTORE`). | Across 2.6 s minimised (`document.hidden === false`), `"Show earlier messages"` remained present (look-back did not run). Within 0.3 s after `SC_RESTORE`, `wantBack()` ran, confirmed no earlier messages, and cleared `"Show earlier messages"` (`null`). | **PASS** |

## Platform notes
- **Windows:** Confirmed tao 0.35.3 delivers `WindowEvent::Resized` on both `SC_MINIMIZE` and `SC_RESTORE`, and `tray.rs` emits `window-shown` reliably even though WebView2 keeps `document.hidden === false` throughout.
- **macOS / Linux:** Not run in this verification.
- **Housekeeping:** Process-tree cleanup verified `0` remaining processes (`app.exe` and all WebView2/conhost children exited cleanly), and `%APPDATA%\com.vantage.chattest\config.json` was restored.
