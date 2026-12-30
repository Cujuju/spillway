# spillway

Electron 45 + SolidJS tray app supervising the CLIProxyAPI fork (Cujuju/CLIProxyAPI).

## Tracker
- GitHub Issues: `Cujuju/spillway`
- Buckets: `area/supervisor`, `area/ui`
- Kinds: `kind/feature`, `bug`
- Arcs: `arc/account-rotation`, `arc/model-drift`

## Layout
- `src/main/`: proxy supervisor, management client, usage poller, tray, IPC.
- `src/preload/`: generic `window.api` built from `src/shared/ipc.ts`.
- `src/renderer/`: Solid UI (pages, components, lib).
- `site/`: the website (`pnpm site`).
- `src/shared/`: types, settings schema and normalizer, tray readings.

## Required task guides

Before working, read every guide that matches the task. Skip unrelated guides. Check again if the scope changes.

| Task | Guide |
| --- | --- |
| Proxy identity, management API, settings, plugins | [Proxy](docs/agents/proxy.md) |
| Codex login, model routing, Claude Code environment | [Clients](docs/agents/clients.md) |
| Usage windows, resets, data transfer, quota estimates, pricing | [Usage](docs/agents/usage.md) |
| Activity, ClickHouse, turns, Thinking, Compare, test plans, Antigravity, timing, drift, canaries | [Reports](docs/agents/activity.md) |
| Writer, retention, compaction, Agent API, data transfer | [Storage](docs/agents/storage.md) |
| Mobile snapshots, LAN, pairing, retries | [Mobile](docs/agents/mobile.md) |
| Renderer, themes, masking, notifications, sidebar, About | [Desktop UI](docs/agents/ui.md) |
| Platforms, tray wording, proxy builds, sidebar versions, packaging, licenses, updates, demo, screenshots | [Release](docs/agents/release.md) |

## Safeguards

- Run only one proxy. Dev can share production credentials. Keep the external management key stable.
- Never write Codex’s `auth.json` or put a key in `config.toml`. Keep raw emails out of views.
- Each app opens only its own database. Keep remote history read-only and out of the writer.
- Give every new management call a fake response in `scripts/demo/server.mts`.

## Checks

`pnpm lint && pnpm typecheck && pnpm test && pnpm smoke` (`smoke` builds first). Unset `ELECTRON_RUN_AS_NODE` before launching Electron.
Never report done, or commit, without a passing `pnpm smoke` this session; quote its `smoke: ok` line. It boots the built app on a throwaway profile and the fake proxy, opens every page and view tab, and fails on a crash or uncaught renderer error. It doesn't cover the `electron-vite dev` server: after changing `electron.vite.config.ts`, also start `pnpm dev`.

`pnpm lint` is oxlint with the StockApp/MoManga/ChattyPop rule set (`.oxlintrc.json`); warnings fail it.
`pnpm typecheck` and `pnpm test` read the `link:` toolkit packages' source through the `cujuju-source` export condition (`customConditions` in both tsconfigs, `ssr.resolve.conditions` in `vitest.config.ts`). Never build the toolkit from Spillway during local checks: its checkout is shared, and rewriting its `dist/` restarts other apps running from it. Only CI and packaging run `scripts/build-linked.mjs`, for the bundled `dist/`.

## Worktrees

`.claude/hooks/guard.mjs` enforces these.
- Every worktree runs its own `pnpm install --frozen-lockfile`. Never link `node_modules` from another checkout: a pnpm run through the link rewrites that checkout's package links, and deleting the worktree strands them.
- Never purge or delete the main checkout's `node_modules`, and never install there while Electron runs from it: an install can wipe the folder, stop at the locked `electron.exe`, and leave packages half deleted.
- Settling a T3 thread removes its worktree. For any other removal on Windows, run `pwsh -NoProfile -File ~/.claude/skills/cujuju/worktree/finish.ps1 -Mode Remove -Target <path>` from outside the worktree, never `git worktree remove`. It unlinks links without touching their targets and keeps the worktree, with a logged reason, if work could be lost.

## Commits

Commit your own changes as soon as the checks pass, without being asked. Other sessions share this checkout, so stage only your own paths and hunks.
