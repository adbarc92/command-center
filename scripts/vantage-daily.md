# The daily copy

`vantage-daily.ps1` keeps a copy of Vantage for everyday use under `%LOCALAPPDATA%\Vantage-daily\`.

```powershell
pwsh scripts/vantage-daily.ps1 build                     # from the daily-driver worktree
pwsh scripts/vantage-daily.ps1 build -Source <worktree>  # from another worktree
pwsh scripts/vantage-daily.ps1 run                       # the current build
pwsh scripts/vantage-daily.ps1 run -Previous             # the build before it
```

- `build` makes a debug build, checks that its `agent-host` loads, then moves `current` to `previous`
  and the new build to `current`. A failed build leaves both alone. Quit the daily copy first.
- The first `build` adds **Vantage (daily)** to the Start menu. It points at the copy of the script
  that made it; if that worktree goes away, delete the shortcut and build again from another.
- The running daily copy uses its own `agent-host` folder beside `Vantage.exe`, not the source tree's.
- The build needs `node`, `npm` and the Rust toolchain. `npm ci` runs in the source worktree.
- It uses the real app identifier, so it shares settings and data with an installed Vantage.
