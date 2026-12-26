# Activity storage and access

## Writer, retention and compaction

- Writer worker: incremental reclamation runs only through `requestVacuum`/`vacuumStep` (`src/main/freelistVacuum.ts`), in bounded steps that yield to queued calls; never run `incremental_vacuum` elsewhere (a test enforces it). Only Settings-requested compaction (`src/main/activityCompaction.ts`, #632) reclaims freelists over `MAX_VACUUM_FREELIST_PAGES` at next launch before other connections open (`VACUUM INTO` staging, `quick_check`, one rename); never run `VACUUM` outside maintenance or migration (test enforced). Expired requests are deleted the same way, only through `markExpired`/`requestPrune` (`src/main/requestPrune.ts`): the mark (`requests-pruning-before` in `meta`) hides them at once, then `PRUNE_SLICE_ROWS` steps delete them. Retention claims use `oldestRetainedDay`, never `min(day)`; day lists, the Agent API and export filter with `retainedDaySql`. Worker `prune`/`setRetention` reply without awaiting the deletion. `ActivityRpc` sends queued appends as one `appendBatch` per round trip; a method joins `PRIORITY_ACTIVITY_METHODS` only if it depends on no queued call (reports may lag like the WAL reader). `sessionUsage` stays queued: the Agent API answers after every queued proxy event.
- `activity_changes` (`src/main/activityChanges.ts`) logs every changed `requests` and `activity_totals` row by trigger, for readers on any connection. A delete of most rows goes through `unloggedDelete`. A reader that finds a gap reloads.

## Agent API

- Agent API (`src/main/agentApi.ts`, `docs/agent-api.md`): read-only loopback HTTP API; `agent-api.json` (mode `0600` on POSIX) publishes `{ url, pid, token }` with a fresh per-launch bearer token. `GET /v1/session-usage` reports a session set plus its descendants from retained requests only (hourly totals have no session key). When requests have aged out or a session is unknown, it withholds totals. T3 threads resolve to `<client>:<nativeId>`.

## Data transfer

- Data transfer: `--data-export=<file>` / `--data-import=<file>`, with a 64-hex `SPILLWAY_TRANSFER_KEY`; each app only ever opens its own database.
