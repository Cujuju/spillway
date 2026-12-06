---
name: restart-dev
description: Start or restart the Spillway dev app through its Start Menu link. Use when asked to run, start, launch, relaunch or restart the dev app, or to pick up a rebuilt proxy.
---

# Restart the dev app

The Start Menu link `Spillway Dev` is the dev app's launcher: it runs `pnpm dev` in the main checkout with no console window, one instance at a time. Dev Electron enables loopback-only CDP on an ephemeral port (`--remote-debugging-port=0`, overridable via `SPILLWAY_CDP_PORT`) and writes `<userData>/DevToolsActivePort`. Always start and restart through it. Never run `pnpm dev` from an agent shell.

## Restart (or start)

From the repo root (main checkout or any worktree):

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .claude/skills/restart-dev/restart-dev.ps1 -Link 'Spillway Dev' -GraceSeconds 30
node .claude/skills/restart-dev/quit.mjs
```

Run them in this order. The script detaches first, so the app comes back even if your turn or shell ends right after the quit. Never quit first and relaunch in a later step: a session that dies in between leaves the app down.

`quit.mjs` discovers the live CDP port from `<userData>/DevToolsActivePort` (verifying liveness against `/json/version`, with `SPILLWAY_CDP_PORT` / `REMOTE_DEBUGGING_PORT` fallback) and asks the app to quit through `window.api.quit()`, which stops the proxy cleanly. A quit took about 10 s when measured; `-GraceSeconds 30` leaves room for that. When the app isn't running, or `DevToolsActivePort` is missing/stale, skip `quit.mjs` or let it fail; the script then force-stops what is left.

The detached script:
1. Waits up to `-GraceSeconds` for the app to exit on its own.
2. Force-stops what is left: the repo's Electron and the link's launcher, with their child processes.
3. Waits up to 60 s for them to exit, then opens the link. If they are still running, it does not relaunch.

The dev command rebuilds the proxy on launch, so a restart also installs a proxy binary that was locked while the app ran.

## Check

- `%TEMP%\Spillway-Dev-restart.log` ends with `relaunched from the Start Menu link`.
- The app is back once `electron.exe` under the repo's `node_modules` has a window and `cli-proxy-api.exe` is running (about 30 s).
- Build and app output: `%TEMP%\spillway-dev-shortcut.log`.

The link always runs the main checkout, never a worktree's changes.
