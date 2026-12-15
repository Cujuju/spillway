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
- `src/shared/`: types, settings schema and normalizer, tray readings.

## Contracts
- Data transfer: `--data-export=<file>` / `--data-import=<file>`, with a 64-hex `SPILLWAY_TRANSFER_KEY`; each app only ever opens its own database.
- Proxy management API: `docs/desktop-api.md` in the fork.
- v8 `PUT /config/<path>` replaces the node with the raw JSON body, so send the value unwrapped (no `{value}`).
- The app authenticates with a per-launch supervisor password (`MANAGEMENT_SUPERVISOR_PASSWORD`), exempt from the loopback IP ban. Other wrong keys still lock 127.0.0.1 out (5 minutes after 5, then 30 minutes after 3); the Proxy page can reset it.
- Outside tools (T3 Code's CLIProxyAPI usage hub) use the stable `managementKey` in `secrets.bin`, written to `management.secret-key`; never rotate it per launch.
- The dev build's proxy uses production's client keys, management secret (bcrypt hash) and auth dir, read from production's `proxy/config.yaml` (`src/main/proxyIdentity.ts`), else its own. Only one proxy runs at a time. The app's client key stays first in `access.api-keys`.
- Codex keeps its built-in OpenAI provider, pointed at the proxy with `openai_base_url = <endpoint>/backend-api/codex`. Never apply a custom `model_provider`: Codex offers some tools (image generation) only on its OpenAI provider or a login-based one. Never write the key into `config.toml`.
- Codex keeps its own ChatGPT login (`auth.json`). The proxy's `codex-login` access provider accepts it on model calls: an OpenAI-signed token for an account the proxy holds as a Codex credential. Account calls (usage, plan) go to chatgpt.com directly, so Apply never sets `chatgpt_base_url`. Codex requires that URL to be https for a real login. Apply and Undo retire the old pool login (`src/main/codexPoolAuth.ts`); never write `auth.json`.
- Codex models route from chatgpt.com's own list, the one Codex's picker shows: the fork registers each Codex login's list when it forwards `GET /backend-api/codex/models` (before Codex receives it) and refreshes it in the background (`internal/codexcatalog`), at the newest Codex `client_version` seen. Static catalog models stay routable; a new Codex model needs no proxy update.
- Claude Code gets the client key as `ANTHROPIC_CUSTOM_HEADERS: X-Api-Key: <key>` (`src/shared/claudeEnv.ts`), never `ANTHROPIC_AUTH_TOKEN`: token mode drops Claude Code out of its subscription login, and it then ignores the proxy's usage-limit headers (T3 Code snooze).
- Versions (sidebar card): `scripts/build-proxy.mjs` stamps the proxy with the newest upstream `v*` tag in the fork and the fork's build ID (`gitBuild` in `appVersion.ts`, `-dirty` when built from uncommitted changes); the app reads them from the `X-CPA-*` management headers. Never add `v*` tags to the fork.
- Window starts (`src/main/windowStarter.ts`): when a 5-hour `on_use` window is idle, the app calls the fork's `POST /usage/start-window`. Those requests carry `purpose: "window-start"` and stay out of Activity.
- Claude resets: preserve `reset_credits.grants` and send the selected `grant_id`; derive scope from `clears` and `gives_back_weekly`, never upstream `type` or campaign IDs. Refuse unknown or stale selections without substituting another grant. Re-read usage after a claim; never clear cooldowns locally. A `reset` whose re-read failed flags the account `awaitingRefresh` (`src/main/usagePoller.ts`): every surface locks its holds and spends are refused until a credit lookup dated after the spend.
- Reset-credit log (`src/main/resetCreditLog.ts`): `reset-credits.jsonl` in the activity storage folder gets every held-balance change (any provider) and every spend attempt with its outcome. Append-only; a failed write keeps its unwritten bytes for the next append. Data transfer carries it; import merges both logs, each entry once, oldest first.
- Updates: `@cujuju/electron-updates` (toolkit), signed chunk updates on every OS; macOS rebuilds the app bundle, Linux replaces the AppImage. GitHub Actions (`.github/workflows/build.yml`) checks main every 3 hours, retries missing platforms while main matches the newest prerelease, and publishes `v<version>` from one source commit with the public toolkit and fork at their latest default branches. `scripts/releaseShared.mts` shares release metadata with the local CLI. `promote` refreshes demo screenshots into an auto-merge PR (`release/screenshots-v<version>`; main takes only PRs), then makes the nightly stable without waiting for it, triggering CI for extra macOS DMG/ZIP installers; manual workflows can publish nightlies or missing stable installers. Feed and signature context: `src/shared/updateFeed.ts`.
- Drift (Activity → Drift) reads local and shared requests. Canary probes (`src/main/canaryService.ts`) send `X-CPA-Purpose: canary`, which the fork marks `purpose: "canary"` so they stay out of Activity.
- ClickHouse read-through (`src/main/activityHistory.ts`, `docs/clickhouse-export.md`) uses SELECTs only. Activity combines source-keyed metadata with local rows in a private reader’s TEMP schema. Never import remote history into the writer or enqueue it for export. Plans keeps its bounded quota reader.
- Thinking report, Overview Compare and test plans read turns through `RetainedTurns` (`src/main/retainedTurns.ts`) on the writer or the Activity history worker: the range's days plus the rest of every session tree they touch, kept current from a TEMP-trigger log of changed rows (another connection's commit reloads). A report that also runs other reads wraps them in `RetainedTurns.snapshot()` so both share one transaction; a caller-owned transaction gets uncached turns. Relink usage identities with `UPDATE`, never `INSERT OR REPLACE`. Never group a time-cut subset of requests; turns and subagents cross range edges.
- Quota spend (`src/main/retainedSpend.ts`): `estimateQuotaWindows` (Plans, forecast, Compare, Agent API, mobile) reads request costs from a per-connection cache, kept current from a TEMP update/delete log and new rowids. Call it inside a read transaction; never mutate its event lists (window indexes key on them).
- Prices: `src/shared/modelPrices.ts` is the bundled, dated table (checked daily against the providers' pages by `scripts/checkPrices.mts`). Models it lacks get prices from LiteLLM's catalog (`src/main/priceCatalog.ts`), downloaded daily and cached in `price-catalog.json`. Every thread that prices calls `installCatalogPrices` with the main process's catalog; bundled entries always win.
- Agent API (`src/main/agentApi.ts`, `docs/agent-api.md`): read-only loopback HTTP API; `agent-api.json` (mode `0600` on POSIX) publishes `{ url, pid, token }` with a fresh per-launch bearer token. `GET /v1/session-usage` reports a session set plus its descendants from retained requests only (hourly totals have no session key). When requests have aged out or a session is unknown, it withholds totals. T3 threads resolve to `<client>:<nativeId>`.
- Antigravity conversation databases (`src/main/antigravityConversation.ts`): `conversations/<id>.db` beside `brain/`, opened read-only. A step's thinking, timing, tool outcome and model code apply only when its type and input/output/cache-read counts match the transcript; else they stay null. Database-only steps (canceled, interrupted, failed) take the transcript's request identity. agy records no thinking level; effort stays the model-name suffix.
- Timing aggregates (`aggregatesTiming`, `src/shared/activityCounts.ts`): latency and TTFT totals, trace metrics and drift measure the proxy's span only. Client-log timing (agy step timestamps, canceled steps included) stays on its request row.
- Writer worker: free pages are reclaimed only through `requestVacuum`/`vacuumStep` (`src/main/freelistVacuum.ts`), in bounded steps that yield to queued calls; never run `incremental_vacuum` elsewhere (a test enforces it). Expired requests are deleted the same way, only through `markExpired`/`requestPrune` (`src/main/requestPrune.ts`): the mark (`requests-pruning-before` in `meta`) hides them at once, then `PRUNE_SLICE_ROWS` steps delete them. Retention claims use `oldestRetainedDay`, never `min(day)`; day lists, the Agent API and export filter with `retainedDaySql`. Worker `prune`/`setRetention` reply without awaiting the deletion. `ActivityRpc` sends queued appends as one `appendBatch` per round trip; a method joins `PRIORITY_ACTIVITY_METHODS` only if it depends on no queued call (reports may lag like the WAL reader). `sessionUsage` stays queued: the Agent API answers after every queued proxy event.
- Proxy settings reach the proxy by rewriting `config.yaml` (`proxy.applyConfig()`); the proxy hot-reloads it. Don't add management PUTs for settings the app owns.
- Plugins live under `plugins.*` in `config.user.yaml`. After management install, copy back `plugins.configs.<id>`. Windows loads plugins without cgo.

- Themes: one palette per theme in `src/shared/themes.ts`, used by the renderer (inline CSS vars) and the window background. Tints derive in `tokens.css`; don't hardcode colours.
- Email masking: the renderer's `snapshot` memo masks every credential field when "Show emails" is off, so views never handle raw emails. Main-process text (notifications) uses `maskEmails`.
- Notifications: the overlay is the linked toolkit package `@cujuju/electron-notices` (generic; no Spillway concepts). Every notice goes through `notify()` (`src/main/notifier.ts`), built with `spillwayNotice()` (`src/shared/notice.ts`: kind → tone, tag, icon; theme → `--notice-*` vars); never `new Notification` elsewhere. Delivery and style are settings. The overlay page (`src/renderer/src/notice/`) only mounts `NoticeOverlay` with Spillway's icons; its bridge is `window.notices` from the preload.
- Proxy status has one indicator: the sidebar's Proxy icon, tinted by state.
- About (Settings → About; macOS app menu opens it): credits live in `src/renderer/src/lib/credits.ts`, one entry per contributor. Logo sizes come from `scripts/make-icon.ps1`.
- License notices ship in `licenses/` (`electron-builder.ts`; `beforePack` fails without them): npm packages per bundle from `rollup-plugin-license` (`electron.vite.config.ts`), Go modules from `go-licenses` (`scripts/build-proxy.mjs`). A Go module released without a LICENSE gets one in `scripts/go-license-overrides/<module>/`.

- Demo and screenshots (`docs/setup.md`): `pnpm demo` runs the app on fake data from `scripts/demo/` (fake proxy, attached with `--proxy-endpoint`); `pnpm demo --screenshots` writes `docs/images/`; `pnpm smoke` is the boot check (see Checks); and `release promote` refreshes them and opens an auto-merge PR. New management calls the app makes need a fake answer in `scripts/demo/server.mts`.

- Platforms: Windows x64, macOS arm64/x64 and Linux x64 (AppImage). Proxy binaries live in `resources/bin/<platform>-<arch>/` (Node names); `scripts/build-proxy.mjs`, `electron-builder.ts` (`${platform}-${arch}`) and `src/main/paths.ts` must agree. UI wording for tray/taskbar comes from `src/renderer/src/lib/platform.ts`. Linux uses XDG autostart and pkexec for Claude Code's managed policy under `/etc/claude-code/`.

## Checks
`pnpm lint && pnpm typecheck && pnpm test && pnpm smoke` (`smoke` builds first). Unset `ELECTRON_RUN_AS_NODE` before launching Electron.
Never report done, or commit, without a passing `pnpm smoke` this session; quote its `smoke: ok` line. It boots the built app on a throwaway profile and the fake proxy, opens every page and view tab, and fails on a crash or uncaught renderer error. It doesn't cover the `electron-vite dev` server: after changing `electron.vite.config.ts`, also start `pnpm dev`.
`pnpm lint` is oxlint with the StockApp/MoManga/ChattyPop rule set (`.oxlintrc.json`); warnings fail it.
`pnpm typecheck` and `pnpm test` read the `link:` toolkit packages' source through the `cujuju-source` export condition (`customConditions` in both tsconfigs, `ssr.resolve.conditions` in `vitest.config.ts`). Never build the toolkit from Spillway during local checks: its checkout is shared, and rewriting its `dist/` restarts other apps running from it. Only CI and packaging run `scripts/build-linked.mjs`, for the bundled `dist/`.
`pnpm proxy:build all` builds the proxy for every shipped target. macOS and Linux binaries load plugins only when built on their own OS (cgo is off in cross-OS builds). macOS packaging only runs on a Mac.

## Worktrees
`.claude/hooks/guard.mjs` enforces these.
- Every worktree runs its own `pnpm install --frozen-lockfile`. Never link `node_modules` from another checkout: a pnpm run through the link rewrites that checkout's package links, and deleting the worktree strands them.
- Never purge or delete the main checkout's `node_modules`, and never install there while Electron runs from it: an install can wipe the folder, stop at the locked `electron.exe`, and leave packages half deleted.
- Remove worktrees with `node scripts/remove-worktree.mts <path> --delete-branch`, never `git worktree remove`. It unlinks every link inside first (targets untouched), then deletes, and names any process holding a locked file. `--orphan` removes a folder git no longer tracks.

## Commits
Commit your own changes as soon as the checks pass, without being asked. Other sessions share this checkout, so stage only your own paths and hunks.
